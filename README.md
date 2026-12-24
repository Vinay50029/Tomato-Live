# Tomato Live

## What Our Application Is For
Tomato Live is a real-time food delivery order dispatch, live rider tracking, and AI support application with a backend API (`src/`) and a React Live Control Center UI (`client/`, served from `public/`).

## What Problem We Are Solving
In food delivery, multiple orders and riders update concurrently. This application aims to solve:
- Reliable order lifecycle transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` / `CANCELLED`) with idempotency.
- Safe rider dispatch without double assignment or exceeding rider capacity.
- High-frequency rider GPS location tracking with offline detection (60s TTL).
- Real-time order status and ETA updates over Server-Sent Events (SSE).
- Verified, idempotent payment webhooks before order acceptance.
- Grounded order-support answers based on actual database and location state.

## How It Works
1. **Order Placement**: A customer places an order (`POST /api/orders`, supports `Idempotency-Key`).
2. **Payment Verification**: A signed HMAC-SHA256 webhook (`POST /api/payments/webhook`) marks payment as `SUCCEEDED`.
3. **Restaurant Acceptance & Ready**: The restaurant moves the order to `ACCEPTED` and then `READY`, which enqueues it into `dispatch_queue`.
4. **Async Rider Dispatch**: The background worker looks up the nearest online rider from the location store and creates a time-bounded dispatch offer (30s window).
5. **Offer Acceptance & Delivery**: The rider accepts the offer (`POST /api/riders/:id/offers/:offerId/accept`), sends GPS location pings (`POST /api/riders/:id/location`), marks `PICKED_UP`, and marks `DELIVERED`.
6. **Live Tracking**: Customers subscribe to `GET /api/orders/:id/track` (SSE) to receive status changes, rider location updates, and Haversine ETA updates.
7. **Support**: `POST /api/support/ask` queries real order, offer, event, and rider data to classify delays and answer customer questions.

## Architecture

```mermaid
flowchart TD
    UI["React Live UI (/) & Swagger (/docs)"] -->|HTTP / SSE| API["Express 5 API Gateway (JWT Auth, Zod, Rate Limiter)"]

    API --> ORD["OrderService & State Machine"]
    API --> LOC["LocationStore (5s Rider GPS Pings)"]
    API --> PAY["Payment Webhook (HMAC-SHA256 & Dedup)"]
    API --> SUP["Grounded AI Support (/api/support/ask)"]

    ORD --> DB[("SQLite WAL: orders, events, dispatch_queue, offers, idempotency, webhooks")]
    PAY --> DB
    SUP --> DB
    SUP --> GEO[("Redis GEO (60s TTL) or In-Memory Spatial Grid")]
    LOC --> GEO

    DB -->|"On READY (outbox)"| WRK["Async Dispatch Worker (Nearest, 30s Timeout, 60s Offline)"]
    GEO --> WRK
    WRK -->|"Atomic CAS Accept"| DB

    ORD --> SSE["Realtime SSE Hub (GET /api/orders/:id/track)"]
    LOC -->|"GPS + Haversine ETA"| SSE
    WRK -->|"Rider Assigned"| SSE
    SSE --> UI
```

## Tech Stack
- **Backend**: Node.js (>= 22), Express.js 5, Zod, `node:sqlite` (WAL), `ioredis`, `swagger-ui-express`, `cors`
- **Frontend**: React 18, Vite 6, `lucide-react`
- **Realtime / Storage**: Server-Sent Events (SSE), SQLite WAL, Redis 7 (optional)
- **Containerization**: Docker, Docker Compose
- **Testing & Simulation**: Node.js native test runner (`node --test`), `scripts/simulate.js`

## Present Errors That Need To Be Corrected
- User location is not fixed — need to ask the user to place or plot the exact location they want.
- Coordination between `rider → restaurant` and then `rider (from restaurant) → customer location` is not accurate functionally.
- On live tracking, the rider should visibly move from their present location to the restaurant and then to the customer location.
- The UI is too complex to navigate; an interviewer reviewing the app does not get clear guidance on how to use it.
- The present architecture is not up to the problem statement architecture.
- **M4** and **M5** are failing as per the problem statement, and riders are not receiving offers.
