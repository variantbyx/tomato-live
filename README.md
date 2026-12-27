# Tomato Live — Order Dispatch & Real-Time Tracking Backend

A production-grade backend for **Tomato Live** built with **Node.js, TypeScript, Fastify 5, PostgreSQL, Redis, and BullMQ**. Designed for high-throughput location ingestion, race-free async order dispatch, live SSE tracking with dynamic ETA, HMAC-signed payment webhooks, and tool-grounded AI support.

## Architecture

```mermaid
flowchart LR
    Client[Customer / Restaurant / Rider] --> API[Fastify API + OpenAPI /docs]
    Pay[Payment Provider] -->|HMAC-SHA256 Webhook| API
    API --> PG[(PostgreSQL\nOrders, Offers, Payments, Audit)]
    API --> Redis[(Redis\nGEO, Offline ZSET, PubSub, Surge)]
    API -->|After COMMIT on READY| Queue[BullMQ Dispatch Queue]
    Queue --> Worker[Async Dispatch Worker\n+ 30s Timeout Jobs]
    Worker --> Redis
    Worker --> PG
    Redis -->|Multiplexed Pub/Sub| SSE[SSE Stream /api/orders/:id/track]
    Sweeper[10s Offline Sweeper\n+ 15s Recovery Sweep] --> Redis
    Sweeper --> PG
    API --> AI[AI Support Module\nTool Calling + Delay Classifier]
    AI --> PG
    AI --> Redis
```

## Key Engineering Guarantees

### 1. How Double Assignment & Over-Capacity Are Prevented (3 Independent Layers)
1. **Deterministic pessimistic row locks:** `POST /api/riders/:id/offers/:offerId/accept` locks `orders` → `riders` → `dispatch_offers` in a single consistent order with `SELECT ... FOR UPDATE`, eliminating both races and deadlocks.
2. **In-lock invariant verification:** Checks `order.status === 'READY'`, `order.rider_id === null`, `offer.status === 'PENDING'`, `offer.expires_at > NOW()` (Postgres DB clock), and `rider.active_orders < rider.capacity`.
3. **Database-level constraints:**
   - Partial unique index `UNIQUE (order_id) WHERE status = 'PENDING'`
   - Partial unique index `UNIQUE (order_id) WHERE status = 'ACCEPTED'`
   - Check constraint `CHECK (active_orders >= 0 AND active_orders <= capacity)`

### 2. What Happens When a Rider Accepts After the 30-Second Timeout
- **Path A (timeout worker ran first):** The offer is already marked `EXPIRED`, so accept returns `409 OFFER_EXPIRED`.
- **Path B (rider races ahead of delayed BullMQ job):** The accept transaction checks `expires_at <= NOW()` against the **PostgreSQL clock**, marks the offer `EXPIRED`, and returns `409 OFFER_EXPIRED`.
- When the delayed timeout job runs, it locks the offer row `FOR UPDATE`, performs a safe no-op if already accepted/cancelled, or marks it `EXPIRED` and enqueues the next rider.

### 3. How 5-Second Location Writes Scale
- Hot-path GPS pings (`POST /api/riders/:id/location`) execute **only in Redis** via a single pipelined round-trip (`GEOADD` + `ZADD` + `HSET` + `SMEMBERS`), avoiding a PostgreSQL write per 5s ping.
- Dirty rider coordinates are batch-flushed to PostgreSQL every 15 seconds.
- Live SSE fan-out uses a **single multiplexed Redis Pub/Sub subscriber** per Node process and O(1) `rider:orders:{id}` active-order lookup.
- Offline detection runs both at **read time** during `GEOSEARCH` and via a **10s background ZSET sweeper** (`ZRANGEBYSCORE riders:seen -inf (now - 60000)`), expiring pending offers and triggering re-dispatch automatically.

### 4. Bonus Features Included
- **Route-compatible 2-order batching** (when `rider.capacity >= 2` and `active_orders === 1`, checking restaurant proximity ≤ 1.5 km and dropoff ≤ 2.5 km or heading delta ≤ 45°, enforced through the same atomic accept lock).
- **Surge-aware dispatch** (`GET /api/dispatch/surge?lat=&lng=`) tracking rolling 2-minute demand vs supply in ~2 km geo cells.
- **Redis-backed rate limiting** (exempting `/health`, `/docs`, `/api/eval/*`, and `/api/payments/webhook` so evaluators are never throttled).

## API Contract & Test Hooks

Interactive OpenAPI documentation is served at **`/docs`**.

| Method & Path | Purpose |
| --- | --- |
| `GET /health` | Readiness check (PostgreSQL + Redis) |
| `POST /api/auth/register` / `POST /api/auth/login` | JWT auth (`customer`, `restaurant`, `rider`, `admin`) |
| `POST /api/orders` | Create order (requires `Idempotency-Key` header) |
| `GET /api/orders/:id` | Order details (`id`, `status`, `total`, timeline, coords) |
| `POST /api/orders/:id/status` | State machine transition (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` / `CANCELLED`) |
| `POST /api/riders/:id/location` | Ingest rider GPS ping into Redis GEO |
| `GET /api/riders/:id/offers` | Exact hook: `{"offers": [{"offer_id", "order_id", ...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | Atomic race-safe offer acceptance |
| `POST /api/riders/:id/offers/:offerId/reject` | Reject offer and immediately re-dispatch |
| `GET /api/orders/:id/track` | **SSE** live tracking stream (Bearer header or `?token=<jwt>`) |
| `POST /api/payments/webhook` | Raw-body HMAC-SHA256 webhook (`X-Signature: t=<unix>,v1=<hex>`) |
| `POST /api/support/ask` | Grounded AI support via tool calls + delay classification |
| `GET /api/ops/delays` | Admin ops view of active orders grouped by delay reason |
| `GET /api/dispatch/surge?lat=&lng=` | Local surge multiplier (bonus) |
| `POST /api/eval/actors` | Exact eval hook (enabled when `ENABLE_EVAL_HOOKS=true`) |

### SSE Events (`GET /api/orders/:id/track`)
Streams typed Server-Sent Events: `snapshot`, `status_changed`, `offer_created`, `offer_expired`, `rider_assigned`, `location_updated`, and `eta_updated` (plus `: keepalive` every 15s).

## Local Development

```bash
# 1. Start PostgreSQL and Redis
docker compose up -d

# 2. Configure environment
cp .env.example .env

# 3. Install dependencies & run
npm install
npm run dev
```

Open **`http://localhost:3000/docs`** for Swagger UI.

## Tests & Load Simulator

```bash
# Type-check & build
npm run build

# Unit tests + integration concurrency tests (integration runs when Postgres + Redis are up)
npm test

# Load simulator: 100 moving riders + 200 orders
BASE_URL=http://localhost:3000 PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate

# End-to-end smoke test against local or live deployment
BASE_URL=https://your-live-url.up.railway.app PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test npm run smoke
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP server port |
| `DATABASE_URL` | — | PostgreSQL connection URL |
| `REDIS_URL` | — | Redis connection URL |
| `JWT_SECRET` | — | Secret key for signing JWTs |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Shared secret for webhook HMAC-SHA256 |
| `ENABLE_EVAL_HOOKS` | `false` | Set `true` to enable `POST /api/eval/actors` |
| `OFFER_TIMEOUT_SECONDS` | `30` | Dispatch offer acceptance window |
| `RIDER_OFFLINE_SECONDS` | `60` | Silence threshold before rider goes offline |
| `GEMINI_API_KEY` | *(optional)* | Enables live Gemini tool-calling for AI support (falls back deterministically when unset) |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Gemini model used by AI support |

## Deployment (Railway)

1. Push this repository to a **public GitHub repo**.
2. Create a new Railway project → add **PostgreSQL** and **Redis** services.
3. Deploy this repo (uses `Dockerfile` + `railway.json` with `/health` healthcheck).
4. Set env vars: `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true`, `GEMINI_API_KEY`.
5. Run `BASE_URL=https://<your-domain> npm run smoke` to verify live.
