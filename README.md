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

## Setup

### Run Locally (Node.js)
1. Install backend dependencies and build the React UI:
   ```bash
   npm install
   npm run build:ui
   ```
2. Copy the example environment file and set your values:
   ```bash
   cp .env.example .env
   ```
3. Start the server:
   ```bash
   npm start
   ```
   The app runs on `http://localhost:3000` (if port `3000` is busy, run `PORT=3001 npm start`). Open `/docs` for OpenAPI docs.

### Run with Docker Compose (with Redis)
```bash
docker compose up --build
```

### Run Tests & Simulator
- Integration & unit tests (dispatch races, idempotency, state machine, webhook security, AI support):
  ```bash
  npm test
  ```
- Load simulator (300 orders and 100 moving riders):
  ```bash
  node scripts/simulate.js --orders=300 --riders=100
  ```

## Environment Variables (`.env.example`)
All configuration flags live in [`.env.example`](.env.example):
- `PORT`, `HOST`: Server port (default `3000`) and bind host (`0.0.0.0`).
- `JWT_SECRET`: Secret used to sign role JWT tokens.
- `PAYMENT_WEBHOOK_SECRET`: Set to `whsec_aiopen_r2_test` for signed payment webhook verification (`WEBHOOK_TOLERANCE_SECONDS=300` replay window).
- `ENABLE_EVAL_HOOKS`: Set to `true` to enable `POST /api/eval/actors` for automated evaluation.
- `REDIS_URL`: Optional Redis connection string (`redis://...`) for Redis GEO rider tracking (falls back to in-memory spatial grid when unset).
- `DB_PATH`: Path to the SQLite WAL database file (default `./data/tomato_live.db`).
- `OFFER_TIMEOUT_MS`: Time a rider has to accept an offer (default `30000` ms / 30 seconds).
- `RIDER_OFFLINE_TTL_MS`: Time before a silent rider goes offline (default `60000` ms / 60 seconds).
- `DISPATCH_SEARCH_RADII_KM`: Expanding search radii in km for nearest riders (default `3,6,12,25`), polled every `DISPATCH_POLL_INTERVAL_MS` (`500` ms).
- `RATE_LIMIT_ENABLED`, `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX_REQUESTS`: API rate limiting settings (`600` req/min default; `5x` ceiling for rider GPS pings & payment webhooks).
- `GEMINI_API_KEY`: Optional Gemini API key for AI Support (falls back to the grounded tool-calling engine if empty).

## Test Logins & Demo Access
- **Interactive UI (Zero-Login Demo)**: Open `/` in any browser (including incognito). It automatically connects via `POST /api/eval/shared-fleet` to a shared city fleet of 8 riders and 3 restaurants so you can pin a location, place an order, pay, mark ready, accept as a rider, drive to pickup/dropoff, and ask AI Support right away.
- **API Test Credentials (`POST /api/auth/register` & `POST /api/auth/login`)**: No hardcoded admin backdoor is seeded in production; create or log in with any role (`customer`, `restaurant`, `rider`, `admin`) to get a signed JWT:
  ```bash
  curl -X POST http://localhost:3000/api/auth/register \
    -H "Content-Type: application/json" \
    -d '{"email":"customer1@tomato.test","password":"Password123!","role":"customer","name":"Demo Customer"}'
  ```
- **Automated Test Hook (`POST /api/eval/actors`)**: When `ENABLE_EVAL_HOOKS=true`, generate ready-to-use actors and JWT tokens for every role in one call:
  ```bash
  curl -X POST http://localhost:3000/api/eval/actors \
    -H "Content-Type: application/json" \
    -d '{"riders":3,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'
  ```
- **Role-Based Auth (`M1`)**: All protected endpoints accept `Authorization: Bearer <token>` JWTs for `customer`, `restaurant`, `rider`, and `admin` roles.

## Feature Status

| Requirement | Status | Summary |
| --- | --- | --- |
| **M1** Auth, Roles & Errors | Done | HS256 JWTs for `customer`, `restaurant`, `rider`, `admin`; Zod validation; one consistent error format |
| **M2** Order State Machine | Done | Legal transitions (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`), cancellation before pickup, `Idempotency-Key` |
| **M3** Rider Locations | Done | High-frequency pings via Redis GEO (or in-memory spatial grid) with 60s silent-rider offline expiry |
| **M4** Async Dispatch | Done | Queue-driven worker, 30s offer window with fair rotation, atomic `BEGIN IMMEDIATE` CAS preventing double assignment or over-capacity |
| **M5** Live Tracking & ETA | Done | Real-time SSE stream (`GET /api/orders/:id/track`) with live rider GPS and updating ETA |
| **M6** Payment Webhooks | Done | Raw-body HMAC-SHA256 `X-Signature` check, replay protection, idempotent `webhook_events` table, order accepted only after payment |
| **M7** AI Support | Done | `POST /api/support/ask` uses real tool calls (`get_order`, `get_order_events`, `get_dispatch_offers`, `get_rider_location_and_eta`, `classify_delay`) and never invents a status |
| **G1** Dispatch Race Tests | Done | `npm test` covers concurrent accept races, capacity limits, timeouts, webhooks, and AI grounding |
| **G2** Simulator Script | Done | `scripts/simulate.js` runs 100+ moving riders and 200–300 orders with 0 double assignments |
| **Bonus** Batching, Surge & Rate Limit | Done | 2-order route batching (`ROUTE_BATCH`), surge-aware assignment, and configurable rate limiting |

## Required Endpoints & AI Tool Names
- **Order & Dispatch Contract**:
  - `POST /api/orders` (requires `Idempotency-Key` header)
  - `POST /api/orders/:id/status`
  - `POST /api/riders/:id/location`
  - `POST /api/riders/:id/offers/:offerId/accept`
  - `GET /api/orders/:id`
  - `GET /api/orders/:id/track` (SSE stream)
  - `GET /docs` (OpenAPI / Swagger UI)
- **Test Hooks & Webhooks**:
  - `POST /api/eval/actors`
  - `GET /api/riders/:id/offers`
  - `POST /api/payments/webhook` (expects `X-Signature: t=<unix>,v1=<hex HMAC-SHA256>`)
- **AI Support & Tools (`POST /api/support/ask`)**:
  - `get_order`
  - `get_order_events`
  - `get_dispatch_offers`
  - `get_rider_location_and_eta`
  - `classify_delay`

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the system diagram, SQLite/Redis data model, and concurrency trade-offs.

## Present Errors That Need To Be Corrected
- User location is not fixed — need to ask the user to place or plot the exact location they want. (Solved)
- Coordination between `rider → restaurant` and then `rider (from restaurant) → customer location` is not accurate functionally. (Solved)
- On live tracking, the rider should visibly move from their present location to the restaurant and then to the customer location. (Solved)
- The UI is too complex to navigate; an interviewer reviewing the app does not get clear guidance on how to use it. (Solved)
- The present architecture is not up to the problem statement architecture. (Solved)
- **M4** and **M5** are failing as per the problem statement, and riders are not receiving offers. (Solved)

## Updates & Problems Solved (Dec 25)

### Problems Faced Today
- After all riders missed the 30-second timer once, the offer kept going back to only the first rider again and again.
- When one rider moved on the map, the timer for other riders restarted, so idle riders went offline after 60 seconds.
- When port `3000` was already busy, the server closed without showing an error message.
- Opening multiple browser tabs created different riders on different maps and slowed down Redis rider search.
- There was no **Cancel Order** button in the UI, the live tracking log repeated the first message on every refresh, and the AI Support answer did not update when the order moved to the next step.

### What We Solved
- **Fair 30-second retry**: Each rider now gets one turn per round, so if everyone misses, it rotates through all riders fairly.
- **Keep riders online**: Moving one rider no longer resets the online timer for the other riders.
- **Clear port error**: The server now prints a clear error if port `3000` is already in use.
- **Same map in all tabs & faster Redis**: All browser tabs now share the same 8 riders and 3 restaurants (separate from test scripts), and Redis finds the nearest rider in one fast step.
- **Cancel button**: Added a **Cancel Order** button that works before pickup and locks after pickup.
- **Gemini AI Support**: Connected Gemini AI to real order data and showed a badge in the UI when Gemini answers.
- **Accurate ETA & live updates**: Fixed ETA speed and `0s` arrival time, stopped repeated log messages, and made AI Support refresh automatically when the order status changes.

## AI Usage Log
- **AI Coding Assistant (Antigravity / Gemini)**: Used to scaffold the Express.js backend modules, SQLite atomic dispatch transactions, Redis GEO store, React 18 tracking UI, automated tests, and documentation (`README.md`, `ARCHITECTURE.md`).
- **Gemini API (Runtime Feature)**: Integrated into `POST /api/support/ask` via function calling (`get_order`, `get_order_events`, `get_dispatch_offers`, `get_rider_location_and_eta`, `classify_delay`) so customer support answers are strictly grounded in live database state, with a deterministic fallback when no API key is set.
- **Human Review & Testing**: All flows (two-leg dispatch, 30s offer rotation, cancellation, Redis GEO, SSE tracking, payment webhooks, and AI support) were manually tested in the live UI and verified with `npm test` and `scripts/simulate.js`.
