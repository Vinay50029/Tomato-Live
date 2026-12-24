# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service and live tracking dashboard for real-time food delivery order lifecycle management, async rider dispatch, 5s GPS location ingestion, SSE live tracking with dynamic ETA, signed payment webhooks, and grounded AI support.

- **Live UI**: `/` (works in incognito with one-click demo actor initialization)
- **OpenAPI Docs**: `/docs` (OpenAPI JSON at `/docs/json`)
- **Architecture Doc**: [ARCHITECTURE.md](./ARCHITECTURE.md)

## Quick Start

### 1. Local Setup (Node.js >= 22)

```bash
cp .env.example .env
npm install
npm --prefix client install && npm run build:ui
npm test          # Runs M1-M7, G1 dispatch race, timeout rollover, offline & SSE tests
npm run simulate  # Runs G2 simulator: 200 orders + 100 moving riders
npm start         # Starts Express server + React Live UI on http://localhost:3000
```

### 2. Docker Compose (App + Redis GEO)

```bash
docker compose up --build
```

## Environment Variables (`.env.example`)

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `./data/tomato_live.db` | SQLite WAL file path |
| `REDIS_URL` | `""` | Optional Redis URL (`redis://redis:6379`). Uses Redis GEO + rate-limiting when set; falls back to O(1) in-memory spatial grid when unset |
| `JWT_SECRET` | dev secret | HS256 JWT signing secret |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for `X-Signature` |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` and demo UI payment helper |
| `OFFER_TIMEOUT_MS` | `30000` | Rider offer acceptance window (30s) |
| `RIDER_OFFLINE_TTL_MS` | `60000` | Silence duration before rider goes offline (60s) |
| `RATE_LIMIT_ENABLED` | `true` | Enables sliding-window rate limiter (`429`) |
| `GEMINI_API_KEY` | `""` | Optional Gemini key for natural-language phrasing on top of grounded tool outputs |

## Test Logins & Demo Access

- **Incognito Live UI (`/`)**: Click **"Initialize Live Demo Actors"** to spawn 5 riders, 2 restaurants, and 2 customers via `POST /api/eval/actors` and test the entire order → payment → async dispatch → live SSE tracking → AI support flow without manual signup.
- **Standard Auth API**: Register/login any role (`customer`, `restaurant`, `rider`, `admin`) via `POST /api/auth/register` and `POST /api/auth/login`.
- **Automated Test Hook**: `POST /api/eval/actors` returns `{ riders: [{ id, token, capacity }], restaurants: [{ id, token }], customers: [{ id, token }] }`.

## Feature Status

| Requirement | Status | Implementation |
|---|---|---|
| **M1** Auth, roles, validation, consistent errors, `/docs` | Complete | HS256 JWT (`customer`, `restaurant`, `rider`, `admin`), Zod schemas, `{ error: { code, message } }`, Swagger UI at `/docs` |
| **M2** Order state machine & idempotency | Complete | Legal transitions `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + `CANCELLED`; `Idempotency-Key` with payload-hash check |
| **M3** Rider locations & 60s offline detection | Complete | `POST /api/riders/:id/location` to Redis GEO or O(1) spatial grid + 60s TTL offline sweeper |
| **M4** Async dispatch, 30s timeout, race safety | Complete | DB-backed queue + worker outside HTTP request; `BEGIN IMMEDIATE` + CAS updates prevent double assignment & capacity overflow |
| **M5** Realtime SSE tracking & ETA | Complete | `GET /api/orders/:id/track` SSE stream with live Haversine ETA updates on status & location pings |
| **M6** Signed & idempotent payment webhooks | Complete | Raw-body HMAC-SHA256 `X-Signature` verification, 300s replay window, `webhook_events` deduplication, payment-before-accept gate |
| **M7** Grounded AI support & delay classifier | Complete | `POST /api/support/ask` runs real DB/location tool calls (`get_order`, `get_order_events`, `get_dispatch_offers`, `get_rider_location_and_eta`, `classify_delay`) |
| **G1** Dispatch race integration tests | Complete | `tests/dispatch_race.test.js` (parallel races, timeout rollover, late accept rejection, offline detection, SSE, batching) |
| **G2** 200–300 order & 100 rider simulator | Complete | `scripts/simulate.js` (verified 300/300 delivered, 0 double assignments, 0 capacity violations) |
| **Bonus** Route batching, surge-aware dispatch, rate limiting | Complete | 2-order route batching (`ROUTE_BATCH`), surge priority/radius scaling, sliding-window `429` rate limiter |

## AI Usage Log

- Used Antigravity AI assistant to scaffold and iterate on the Node.js + Express.js backend modules, SQLite WAL schema, Redis GEO / spatial grid location stores, async dispatch worker, SSE tracking gateway, test suites, 300-order simulator, `ARCHITECTURE.md`, and the Live UI (`public/`).
- All endpoints, concurrency invariants, webhook signature verification, and simulator benchmarks were verified by running `npm test` and `node scripts/simulate.js --orders=300 --riders=100` locally.

## Simulator

```bash
npm run simulate
# Or 300 orders & 100 moving riders:
node scripts/simulate.js --orders=300 --riders=100
```
