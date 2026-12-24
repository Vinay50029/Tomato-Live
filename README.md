# Tomato Live — Real-Time Order Dispatch, Tracking & Control Center

Backend service and React Live Control Center for real-time food delivery order lifecycle management, durable async rider dispatch, 5s GPS location ingestion, Server-Sent Events (SSE) live tracking with dynamic Haversine ETA, signed payment webhooks, fixed-window rate limiting, and grounded AI support.

- **Live Control Center UI**: `/` (React + Vite app pre-built to `public/`, works in incognito with one-click fleet initialization)
- **OpenAPI / Swagger UI**: `/docs` (OpenAPI 3.0.3 JSON spec at `/docs/json`)
- **Health Endpoint**: `/health`
- **Architecture Doc**: [ARCHITECTURE.md](./ARCHITECTURE.md)

---

## What Has Been Developed

### Backend (`src/`)
- **Auth & Role Guards ([src/auth/](./src/auth/), [src/routes/auth.js](./src/routes/auth.js))**: Scrypt password hashing (`salt:hash`), HS256 JWT issuance/verification (7-day TTL), `GET /api/auth/me`, and role-based access control (`customer`, `restaurant`, `rider`, `admin`).
- **SQLite WAL Persistence ([src/db/database.js](./src/db/database.js), [src/db/schema.js](./src/db/schema.js))**: Relational schema (`users`, `restaurants`, `riders`, `orders`, `order_events`, `dispatch_offers`, `dispatch_queue`, `idempotency_keys`, `webhook_events`) using Node's built-in `node:sqlite` (`DatabaseSync`) with serialized `BEGIN IMMEDIATE` write transactions.
- **Order Lifecycle & Idempotency ([src/orders/stateMachine.js](./src/orders/stateMachine.js), [src/orders/service.js](./src/orders/service.js))**: Strict transition rules (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` and `CANCELLED`), payment-before-accept enforcement, append-only `order_events` audit log, and `Idempotency-Key` / `X-Idempotency-Key` replay protection with SHA-256 request-body conflict detection (`409 IDEMPOTENCY_CONFLICT`).
- **Spatial Telemetry & Offline Detection ([src/location/](./src/location/))**: Dual location backend supporting Redis GEO (`GEOADD` / `GEOSEARCH ... BYRADIUS` + 60s `EX` TTL + `ZSET` last-seen index in [redisStore.js](./src/location/redisStore.js)) when `REDIS_URL` is configured, or an O(1) cell-grid in-memory fallback ([memoryStore.js](./src/location/memoryStore.js)) when unset.
- **Async Dispatch Worker ([src/dispatch/queue.js](./src/dispatch/queue.js), [src/dispatch/worker.js](./src/dispatch/worker.js))**: Durable SQLite-backed `dispatch_queue` outbox processed outside HTTP requests; expanding radius search (`DISPATCH_SEARCH_RADII_KM`, widening to `50` km under high surge), dynamic surge multiplier (`1.0x`–`2.0x`), 2-order compatible `ROUTE_BATCH` scoring (pickup separation ≤ `1.2` km, dropoff detour ≤ `2.5` km), 30s offer expiry & next-rider rollover sweeper, 60s silent-rider offline sweeper, and atomic CAS `acceptOffer()` (`0` double assignments, strict `active_orders_count < capacity`).
- **Realtime SSE Hub & Dynamic ETA ([src/realtime/hub.js](./src/realtime/hub.js), [src/realtime/eta.js](./src/realtime/eta.js))**: Per-order SSE streams (`GET /api/orders/:id/track`, supporting Bearer header or `?token=` query auth for `EventSource`) with 15s keepalive heartbeats and live Haversine ETA recalculation on status changes, rider assignments, and rider GPS pings.
- **Signed & Idempotent Payment Webhooks ([src/payments/service.js](./src/payments/service.js), [src/routes/payments.js](./src/routes/payments.js))**: Mounted before `express.json()` using raw body bytes for HMAC-SHA256 `X-Signature` (`t=<unix>,v1=<hex>`) verification, 300s replay-window enforcement, order amount validation, and `webhook_events` deduplication (`payment.succeeded` / `payment.failed`).
- **Grounded AI Support Agent ([src/support/agent.js](./src/support/agent.js), [src/routes/support.js](./src/routes/support.js))**: Executes 5 real DB/location tool calls (`get_order`, `get_order_events`, `get_dispatch_offers`, `get_rider_location_and_eta`, `classify_delay`), classifies operational delay causes (`NONE_ON_TRACK`, `PAYMENT_PENDING`, `RESTAURANT_CONFIRMATION_DELAY`, `RESTAURANT_PREP_DELAY`, `DISPATCH_OFFER_TIMEOUT`, `NO_RIDER_AVAILABLE`, `RIDER_OFFLINE`, `RIDER_PICKUP_DELAY`, `TRANSIT_DELAY`, `ORDER_CANCELLED`), returns deterministic grounded responses + full tool-call traces, and optionally rephrases via Gemini (`gemini-2.0-flash`) when `GEMINI_API_KEY` is set.
- **Rate Limiter & Ops/Eval APIs ([src/middleware/rateLimit.js](./src/middleware/rateLimit.js), [src/routes/ops.js](./src/routes/ops.js), [src/routes/eval.js](./src/routes/eval.js))**: Redis or in-memory fixed-window rate limiter with `X-RateLimit-*` and `429 Retry-After` headers (`5x` budget on rider GPS pings, `1/4` budget capped ≥ 30 on `/api/support/*`), admin `/api/ops/metrics`, and eval hooks (`POST /api/eval/actors`, `POST /api/eval/simulate-payment`).

### Frontend Live Control Center (`client/` → `public/`)
Built with React 18, Vite 6, and `lucide-react`, featuring live `/health` telemetry KPIs, a one-click **"Initialize Live Fleet (8 Riders, 3 Restaurants)"** action (`8` riders with capacity `2`, `3` restaurants, `3` customers), and an **Auto-Pilot** mode across four workspace tabs:
1. **Ops Radar & Dispatch ([CityRadarMap.jsx](./client/src/components/CityRadarMap.jsx), [App.jsx](./client/src/App.jsx))**: Interactive zoomable SVG city radar centered on Bengaluru (`12.9716, 77.5946`) showing restaurants, customer dropoffs, active delivery paths, and live/batched riders, alongside idempotent order creation and manual payment/status transition controls.
2. **Customer Tracker & AI ([CustomerTracker.jsx](./client/src/components/CustomerTracker.jsx))**: 5-stage progress stepper, live `EventSource` SSE feed inspector, and Grounded AI Support Copilot with quick-ask buttons and expandable tool-call outputs.
3. **Rider App Simulator ([RiderSimulator.jsx](./client/src/components/RiderSimulator.jsx))**: Rider profile switcher displaying active capacity load, 30s offer countdown bars with strategy badges (`NEAREST`, `SURGE_NEAREST`, `ROUTE_BATCH`), atomic offer acceptance, GPS step pinging, and `PICKED_UP` / `DELIVERED` transitions.
4. **Concurrency Burst Lab ([BurstLab.jsx](./client/src/components/BurstLab.jsx))**: In-browser load tester that fires 2–50 concurrent orders, simulated payment webhooks, and 1–30 parallel rider offer races against the live server and reports delivery counts, double assignments, capacity violations, and elapsed time.

---

## Project Structure

```text
.
├── client/                     # React + Vite Live Control Center source
│   ├── src/
│   │   ├── components/
│   │   │   ├── BurstLab.jsx
│   │   │   ├── CityRadarMap.jsx
│   │   │   ├── CustomerTracker.jsx
│   │   │   └── RiderSimulator.jsx
│   │   ├── App.jsx
│   │   ├── api.js
│   │   ├── main.jsx
│   │   └── styles.css
│   ├── index.html
│   ├── package.json
│   └── vite.config.js          # Builds to ../public and proxies /api, /health, /docs in dev
├── public/                     # Built static frontend served at /
├── scripts/
│   └── simulate.js             # End-to-end multi-order & moving-rider simulator
├── src/
│   ├── auth/                   # HS256 JWT & auth/role middleware
│   ├── db/                     # node:sqlite database wrapper & WAL schema
│   ├── dispatch/               # Durable SQLite dispatch queue & async worker
│   ├── location/               # Haversine math, memory spatial grid & Redis GEO stores
│   ├── middleware/             # Redis / in-memory rate limiter
│   ├── orders/                 # Order state machine & OrderService
│   ├── payments/               # HMAC-SHA256 webhook verification & deduplication
│   ├── realtime/               # SSE hub & Haversine ETA computation
│   ├── routes/                 # auth, eval, ops, orders, payments, riders, support
│   ├── support/                # Grounded tool-calling AI support agent
│   ├── app.js                  # Express 5 app assembly & graceful shutdown
│   ├── config.js               # Environment configuration loader
│   ├── errors.js               # Unified { error: { code, message, details? } } formatter
│   ├── index.js                # Entrypoint
│   └── openapi.js              # OpenAPI 3.0.3 specification for /docs
├── tests/
│   ├── api.test.js             # API, auth, idempotency, webhook, AI support & rate limit tests
│   └── dispatch_race.test.js   # Parallel race, timeout rollover, offline & SSE tests
├── ARCHITECTURE.md
├── Dockerfile                  # Node 24-slim multi-step build (builds client -> public)
├── docker-compose.yml          # App + Redis 7 Alpine with persistent SQLite volume
├── .env.example
└── package.json
```

---

## Quick Start

### 1. Local Setup (Node.js >= 22)

```bash
cp .env.example .env
npm install
npm --prefix client install && npm run build:ui
npm test          # Runs tests/api.test.js and tests/dispatch_race.test.js
npm run simulate  # Runs scripts/simulate.js (default: 200 orders, 100 riders)
npm start         # Starts Express server + built React Live UI on http://localhost:3000
```

> `public/` already includes a built frontend bundle, so `npm start` works out of the box; run `npm run build:ui` after editing files under `client/`.

### 2. Development Mode (API Watch + Vite HMR)

Run the backend and Vite dev server in separate terminals:

```bash
# Terminal 1: Express API with file watching on :3000
npm run dev

# Terminal 2: Vite dev server on :5173 (proxies /api, /health, /docs -> :3000)
npm --prefix client run dev
```

### 3. Docker Compose (App + Redis GEO)

```bash
docker compose up --build
```

This starts `redis:7-alpine` on port `6379` and the Node 24 app on port `3000` with `REDIS_URL=redis://redis:6379` and a named volume (`tomato_data`) mounted at `/app/data`.

---

## Environment Variables (`.env.example`)

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | Bind host |
| `NODE_ENV` | `development` | Runtime environment (`development`, `test`, `production`) |
| `DB_PATH` | `./data/tomato_live.db` | SQLite WAL database path (supports `:memory:` in tests) |
| `REDIS_URL` | `""` | Optional Redis URL (`redis://redis:6379`). Enables Redis GEO + Redis rate limiting; falls back to O(1) in-memory spatial grid + memory buckets when unset |
| `JWT_SECRET` | `tomato_live_dev_jwt_secret_change_in_prod` | HS256 JWT signing secret |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for `X-Signature` verification |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Max age/skew allowed on webhook timestamps (`t=`) |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `/api/eval/actors` and `/api/eval/simulate-payment` |
| `OFFER_TIMEOUT_MS` | `30000` | Rider dispatch offer acceptance window (30s) |
| `RIDER_OFFLINE_TTL_MS` | `60000` | Silence duration before rider is marked offline (60s) |
| `DISPATCH_SEARCH_RADII_KM` | `3,6,12,25` | Expanding rider search radii in km |
| `DISPATCH_POLL_INTERVAL_MS` | `500` | Background queue poll interval in ms |
| `RATE_LIMIT_ENABLED` | `true` | Enables rate limiter (`429 RATE_LIMIT_EXCEEDED`) |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate limit window duration in ms |
| `RATE_LIMIT_MAX_REQUESTS` | `600` | Base request cap per window (`5x` for rider location pings, `max(30, cap/4)` for support) |
| `GEMINI_API_KEY` | `""` | Optional Gemini key (`gemini-2.0-flash`) for natural-language phrasing over grounded tool outputs |
| `OPENAI_API_KEY` | `""` | Loaded in config / `.env.example` (currently unused by `SupportAgent`) |

---

## API Endpoints Summary

| Method & Path | Auth / Role | Purpose |
|---|---|---|
| `GET /health` | Public | Health check, location backend, online riders, pending queue, active SSE streams, surge |
| `GET /docs`, `GET /docs/json` | Public | Swagger UI and OpenAPI 3.0.3 JSON specification |
| `GET /api/ops/metrics` | `admin` | Order status counts, dispatch counters, and live telemetry |
| `POST /api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` and return JWT |
| `POST /api/auth/login` | Public | Authenticate with email/password and return JWT |
| `GET /api/auth/me` | Any authenticated | Return current authenticated user profile |
| `POST /api/orders` | `customer`, `admin` | Create order (supports `Idempotency-Key` with SHA-256 payload check) |
| `GET /api/orders/:id` | Owning actor / `admin` | Get order details, live rider location, and ETA |
| `POST /api/orders/:id/status` | Role-guarded | Transition state (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` / `CANCELLED`) |
| `GET /api/orders/:id/track` | Owning actor / `admin` | Subscribe to SSE live tracking stream (Bearer header or `?token=`) |
| `POST /api/riders/:id/location` | Owning `rider` / `admin` | Ingest GPS ping, mark rider online, and push ETA updates to SSE streams |
| `GET /api/riders/:id/offers` | Owning `rider` / `admin` | List active `PENDING` dispatch offers within acceptance window |
| `POST /api/riders/:id/offers/:offerId/accept` | Owning `rider` / `admin` | Atomically accept offer (`BEGIN IMMEDIATE` CAS) or return `409 OFFER_EXPIRED` |
| `POST /api/payments/webhook` | `X-Signature` HMAC | Raw-body HMAC-SHA256 payment webhook (`payment.succeeded` / `payment.failed`) |
| `POST /api/support/ask` | Owning actor / `admin` | Grounded AI support with DB/location tool calls and delay classification |
| `POST /api/eval/actors` | `ENABLE_EVAL_HOOKS` | Bulk-spawn online riders, restaurants, and customers near coordinates |
| `POST /api/eval/simulate-payment` | `ENABLE_EVAL_HOOKS` | Server-side signed `payment.succeeded` webhook helper for the Live UI |

---

## Test Logins & Demo Access

- **Incognito Live UI (`/`)**: Open `http://localhost:3000/` and click **"Initialize Live Fleet (8 Riders, 3 Restaurants)"** to spawn 8 riders (`capacity=2`), 3 restaurants, and 3 customers via `POST /api/eval/actors` and run the full lifecycle manually or with **Auto-Pilot**.
- **Standard Auth API**: Register or log in any role (`customer`, `restaurant`, `rider`, `admin`) via `POST /api/auth/register` and `POST /api/auth/login`.
- **Automated Eval Hook**: `POST /api/eval/actors` returns `{ riders: [{ id, token, capacity, lat, lng }], restaurants: [{ id, token, lat, lng }], customers: [{ id, token }] }`.

---

## Feature Status

| Requirement | Status | Implementation |
|---|---|---|
| **M1** Auth, roles, validation, consistent errors, `/docs` | Complete | HS256 JWT (`customer`, `restaurant`, `rider`, `admin`), scrypt hashes, Zod schemas, `{ error: { code, message } }`, Swagger UI at `/docs` |
| **M2** Order state machine & idempotency | Complete | Legal transitions `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + `CANCELLED`; `Idempotency-Key` with payload-hash check |
| **M3** Rider locations & 60s offline detection | Complete | `POST /api/riders/:id/location` to Redis GEO or O(1) spatial grid + 60s TTL offline sweeper |
| **M4** Async dispatch, 30s timeout, race safety | Complete | Durable SQLite `dispatch_queue` + worker outside HTTP request; `BEGIN IMMEDIATE` + CAS updates prevent double assignment & capacity overflow |
| **M5** Realtime SSE tracking & ETA | Complete | `GET /api/orders/:id/track` SSE stream with live Haversine ETA updates on status changes & GPS pings |
| **M6** Signed & idempotent payment webhooks | Complete | Raw-body HMAC-SHA256 `X-Signature` verification, 300s replay window, `webhook_events` deduplication, payment-before-accept gate |
| **M7** Grounded AI support & delay classifier | Complete | `POST /api/support/ask` runs 5 DB/location tool calls (`get_order`, `get_order_events`, `get_dispatch_offers`, `get_rider_location_and_eta`, `classify_delay`) |
| **G1** Dispatch race integration tests | Complete | `tests/dispatch_race.test.js` (parallel accept races, timeout rollover, late accept `409`, offline detection, SSE ETA decrease, 2-order batching & 3rd-order block) |
| **G2** Multi-order & moving-rider simulator | Complete | `scripts/simulate.js` (configurable load simulation asserting 0 double assignments, 0 capacity violations, 100% delivery) |
| **Bonus** Route batching, surge, rate limiting & Live UI | Complete | 2-order `ROUTE_BATCH`, surge multiplier/radius scaling, fixed-window `429` rate limiter, React + Vite Control Center (`client/` → `public/`), `Dockerfile` + `docker-compose.yml` |

---

## Automated Tests & Simulator

### Test Suites (`npm test`)
Uses Node's native test runner (`node --test tests/*.test.js`) against isolated in-memory SQLite instances:
- [tests/api.test.js](./tests/api.test.js): Verifies `/` Live UI & `/docs`, JWT/role enforcement & Zod error formatting, `Idempotency-Key` replay & `409` conflict, payment-before-accept gate, forged/stale/replayed webhook rejection, grounded AI support tool trace, cancellation transitions, and `429 RATE_LIMIT_EXCEEDED` headers.
- [tests/dispatch_race.test.js](./tests/dispatch_race.test.js): Verifies parallel offer-accept races (200/409 exclusivity & capacity ≤ 2), 30s timeout rollover & late-accept rejection, 60s offline silent-rider filtering & live SSE ETA progression, and 2-order `ROUTE_BATCH` capacity enforcement.

### Load & Concurrency Simulator (`npm run simulate`)

```bash
# Default: 200 orders, 100 moving riders, 15 restaurants, 100 customers (in-process server)
npm run simulate

# Custom scale or against a running server URL:
node scripts/simulate.js --orders=300 --riders=100
node scripts/simulate.js --orders=200 --riders=100 --url=http://127.0.0.1:3000
```

Asserts `doubleAssignments === 0`, `capacityViolations === 0`, and all created orders reach `DELIVERED`, reporting `p50` and `p95` assignment latencies.

---

## AI Usage Log

- Used Antigravity AI assistant to scaffold and iterate on the Node.js + Express.js backend modules, SQLite WAL schema, Redis GEO / in-memory spatial grid location stores, durable async dispatch worker, SSE tracking gateway, rate limiter, test suites, simulator script, `ARCHITECTURE.md`, `Dockerfile` / `docker-compose.yml`, and the React + Vite Live Control Center (`client/` built to `public/`).
