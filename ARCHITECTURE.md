# Tomato Live — Architecture & Design

## 1. System Diagram

```
                        ┌───────────────────────────────┐
                        │  Live UI (/) & Swagger (/docs)│
                        └───────────────┬───────────────┘
                                        │ HTTP / SSE
                                        ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                         Express.js API Gateway                            │
│  • JWT Auth & Role Guard (customer, restaurant, rider, admin)             │
│  • Sliding-Window Rate Limiter (Redis / In-Memory)                        │
│  • Zod Input Validation & Consistent { error: { code, message } }         │
└───────┬───────────────┬───────────────┬───────────────┬───────────────────┘
        │               │               │               │
        ▼               ▼               ▼               ▼
┌──────────────┐ ┌──────────────┐ ┌───────────┐ ┌───────────────────────────┐
│ OrderService │ │ LocationStore│ │ Payment   │ │ Grounded AI Support       │
│ & State      │ │ (5s pings)   │ │ Webhook   │ │ (POST /api/support/ask)   │
│ Machine      │ │              │ │ (HMAC-256)│ │ • Real tool calls on DB   │
└──────┬───────┘ └──────┬───────┘ └─────┬─────┘ │ • Delay classifier        │
       │                │               │       └───────────────────────────┘
       ▼                ▼               ▼
┌──────────────────────────────┐  ┌─────────────────────────────────────────┐
│ SQLite WAL (BEGIN IMMEDIATE) │  │ Redis GEO (GEOADD / GEOSEARCH + 60s TTL)│
│ • orders, order_events       │  │ or O(1) In-Memory Spatial Grid Fallback │
│ • dispatch_offers            │  └────────────────────┬────────────────────┘
│ • dispatch_queue (outbox)    │                       │
│ • idempotency_keys           │                       │
│ • webhook_events             │                       │
└──────────────┬───────────────┘                       │
               │ (on READY)                            │
               ▼                                       ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                     Async Dispatch Worker & Sweepers                      │
│  • Consumes dispatch_queue outside HTTP request                           │
│  • Nearest-rider lookup + Surge multiplier + 2-order Route Batching       │
│  • 30s offer timeout sweeper & next-rider rollover                        │
│  • 60s silent-rider offline sweeper                                       │
│  • Atomic acceptOffer() CAS transaction (0 double-assign, <= capacity)    │
└──────────────────────────────┬────────────────────────────────────────────┘
                               │
                               ▼
                 ┌───────────────────────────┐
                 │ Realtime SSE Hub          │
                 │ GET /api/orders/:id/track │
                 │ Dynamic Haversine ETA     │
                 └───────────────────────────┘
```

## 2. Data Model

### Relational Tables (SQLite WAL)
- **`users`**: `id`, `email`, `password_hash` (scrypt), `role` (`customer|restaurant|rider|admin`), `name`, `created_at`.
- **`restaurants`**: `id` (FK -> `users`), `name`, `lat`, `lng`.
- **`riders`**: `id` (FK -> `users`), `capacity` (default `2`), `active_orders_count`, `is_online`, `last_seen_at`, `lat`, `lng`.
- **`orders`**: `id`, `customer_id`, `restaurant_id`, `assigned_rider_id`, `status` (`PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED`), `payment_status` (`PENDING|SUCCEEDED|FAILED`), `total`, `items_json`, `pickup_lat/lng`, `dropoff_lat/lng`, `surge_multiplier`, `batch_group_id`, `dispatch_strategy`, lifecycle timestamps.
- **`order_events`**: Append-only audit log of every state transition, payment event, offer creation/expiry, and rider assignment.
- **`dispatch_offers`**: `id`, `order_id`, `rider_id`, `status` (`PENDING|ACCEPTED|EXPIRED|SUPERSEDED|CANCELLED|REJECTED`), `attempt_number`, `distance_km`, `strategy`, `expires_at` (`created_at + 30000ms`).
- **`dispatch_queue`**: Durable job queue (`order_id`, `status`, `priority`, `attempts`, `available_at`) ensuring dispatch never blocks HTTP requests.
- **`idempotency_keys`**: `(scope, key)` composite PK storing `request_hash`, `response_status`, `response_body`.
- **`webhook_events`**: `id` PK storing processed payment webhook IDs for idempotency.

### Spatial Telemetry Store (Redis GEO / Memory Spatial Grid)
- **`tomato:riders:geo`**: Geospatial index (`GEOADD` / `GEOSEARCH ... BYRADIUS ... ASC`).
- **`tomato:rider:loc:<riderId>`**: JSON telemetry with 60-second TTL (`EX 60`).
- **`tomato:riders:last_seen`**: Sorted set of timestamps for O(log N) offline sweeping.

## 3. Key Trade-offs & Concurrency Guarantees

1. **Preventing Double Assignment & Capacity Overflow**:
   - `acceptOffer()` runs inside a single serialized `BEGIN IMMEDIATE` transaction with conditional CAS updates (`WHERE assigned_rider_id IS NULL AND status = 'READY'` and `WHERE active_orders_count < capacity`).
   - Trade-off: Serialized write transactions cap single-node write throughput at a few thousand writes/sec, which easily exceeds 50,000 orders/day (~0.6 orders/sec avg, ~20/sec peak) while guaranteeing zero race conditions.
2. **Late Accepts After 30s Timeout**:
   - Even before the 500ms background expiry sweeper runs, `acceptOffer()` checks `offer.expires_at < now` inside the write transaction, marks the offer `EXPIRED`, re-enqueues the order, and rejects the late rider with `409 OFFER_EXPIRED`.
3. **Scaling 5-Second Location Pings**:
   - High-frequency GPS writes go to Redis GEO (or the O(1) in-memory spatial grid) rather than locking SQL order rows on every ping.
4. **SSE vs WebSocket**:
   - SSE (`GET /api/orders/:id/track`) works over standard HTTP/1.1 & HTTP/2, reconnects natively in browsers via `EventSource`, and needs no WebSocket upgrade proxy config.
5. **Single Deployable with SQLite WAL vs Separate DB Cluster**:
   - Embedded SQLite WAL keeps local setup and single-container hosting (Render/Railway/Fly) zero-config, while `REDIS_URL` enables external Redis GEO & rate limiting when scaling out.
