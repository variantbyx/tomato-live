# Tomato Live — Architecture & Engineering Design

**Tomato Live** is an order dispatch, payment verification, real-time tracking, and grounded AI support backend engineered to handle **50,000+ orders/day** in a single city with **zero double assignments**, **zero rider capacity violations**, and **sub-second live tracking updates**.

> This document describes the exact architecture, data invariants, concurrency protocols, failure handling, and scaling path implemented in this repository.

---

## 1. System Overview

```mermaid
flowchart LR
    C["Customer / Restaurant / Rider"] -->|REST + JWT| API["Fastify 5 API (OpenAPI /docs)"]
    C -->|SSE Stream| SSE["Realtime Gateway (/api/orders/:id/track)"]
    P["Payment Provider"] -->|Raw-Body HMAC Webhook| API

    API --> PG[("PostgreSQL (Source of Truth)")]
    API --> R[("Redis (GEO, ZSET, Pub/Sub, Surge, Rate Limit)")]

    API -.->|"After DB COMMIT (READY)"| Q["BullMQ Queue (dispatch)"]
    Q --> W["Async Dispatch Worker (concurrency: 15)"]
    W --> R
    W --> PG

    S1["Offline Rider Sweeper (every 10s)"] --> R
    S1 --> PG
    S2["Batch Location Flusher (every 15s)"] --> PG
    S3["Recovery Sweeper (every 15s)"] --> PG
    S3 --> Q

    R -->|Multiplexed Pub/Sub| SSE
    API --> AI["AI Support Module (Tool Calling + Fallback)"]
    AI --> PG
    AI --> R
    AI --> LLM["Gemini API (Optional)"]
```

### Key Architectural Choices

| Decision | Choice | Why |
| --- | --- | --- |
| Deployment shape | Single deployable with modular boundaries | Runs Fastify API, BullMQ worker, and background sweepers in one container with clean shutdown and simple ops on Railway/Render. |
| Source of truth | PostgreSQL | ACID transactions, `SELECT ... FOR UPDATE` row locks, partial unique indexes, `CHECK` constraints, and DB-clock expiry checks guarantee correctness under races. |
| Hot path store | Redis (`GEO`, `ZSET`, `Hash`, `Set`, `Pub/Sub`) | Absorbs 5-second GPS pings in O(log N) memory operations with zero synchronous PostgreSQL write per ping. |
| Async dispatch | BullMQ delayed + immediate jobs | Decouples dispatch from HTTP requests; natively supports 30-second delayed offer-timeout jobs and exponential backoff retries. |
| Realtime tracking | Server-Sent Events (SSE) | Works over standard HTTP/HTTPS proxies with Bearer header or `?token=` query auth, built-in reconnection semantics, and simple automated testing. |
| Error contract | Single JSON envelope | Every error (`400`, `401`, `403`, `404`, `409`, `429`, `500`) returns `{ error: { code, message, details?, request_id } }`. |

---

## 2. Repository & Module Map

```text
src/
├── server.ts                      # Boot sequence, safe config summary, fatal error diagnostics, graceful shutdown
├── app.ts                         # Fastify builder, CORS, empty-body JSON parser, plugins, routes, /health
├── config/
│   └── env.ts                     # dotenv/config + Zod env validation (empty-string normalization)
├── db/
│   ├── pool.ts                    # pg Pool, Neon SSL / channel_binding sanitizer, withTransaction() helper
│   ├── migrate.ts                 # Idempotent SQL migration runner (primary + fallback dir resolution)
│   └── migrations/
│       └── 001_init.sql           # Complete schema, indexes, partial unique indexes, CHECK constraints
├── redis/
│   └── client.ts                  # ioredis command client, BullMQ factory, multiplexed Pub/Sub subscriber, TLS
├── lib/
│   ├── errors.ts                  # AppError class + PostgreSQL error guard
│   ├── geo.ts                     # Haversine distance, bearing, angle delta, geoCellKey, dynamic ETA engine
│   └── logger.ts                  # pino structured JSON logger (no dev-only transports)
├── plugins/
│   ├── auth.ts                    # @fastify/jwt decorator + authenticate() / requireRoles(...)
│   ├── error-handler.ts           # Unified error envelope (incl. 429 RATE_LIMITED safety)
│   ├── rate-limit.ts              # Redis-backed rate limiter keyed by JWT sub / rider_id / IP
│   └── swagger.ts                 # OpenAPI 3.0 spec & Swagger UI served at /docs
├── modules/
│   ├── auth/routes.ts             # POST /api/auth/register, POST /api/auth/login
│   ├── orders/
│   │   ├── state-machine.ts       # Legal transition graph & per-role permission matrix
│   │   └── routes.ts              # POST /api/orders (idempotent), GET /api/orders/:id, POST /status
│   ├── payments/routes.ts         # Encapsulated raw-Buffer HMAC webhook + replay guard
│   ├── riders/
│   │   ├── service.ts             # Redis GEO hot path, read-time freshness, 10s offline sweep, 15s DB flush
│   │   └── routes.ts              # POST /api/riders/:id/location, GET /api/riders/:id/offers
│   ├── dispatch/
│   │   ├── engine.ts              # BullMQ worker, 3-layer race-safe accept/reject, timeout, recovery sweep
│   │   ├── scoring.ts             # Surge demand/supply multiplier + route-compatible 2-order batching
│   │   └── routes.ts              # POST .../accept, POST .../reject, GET /api/dispatch/surge
│   ├── tracking/routes.ts         # GET /api/orders/:id/track (SSE stream + snapshot + keepalive)
│   ├── support/
│   │   ├── tools.ts               # Read-only DB/Redis tool functions + deterministic delay classifier
│   │   └── routes.ts              # POST /api/support/ask (Gemini tool loop + fallback), GET /api/ops/delays
│   └── eval/routes.ts             # POST /api/eval/actors (env-flagged via ENABLE_EVAL_HOOKS=true)
└── types/
    └── fastify.d.ts               # TypeScript module augmentations for JWT & Fastify decorators

tests/
├── unit.test.ts                   # State machine, HMAC, geo/ETA, batching, delay classifier, SSL/TLS helpers
├── app-contract.test.ts           # OpenAPI spec, error envelope, empty JSON body, raw-whitespace HMAC
└── dispatch-race.test.ts          # Live Postgres/Redis tests: idempotency, 20x accept race, timeout, capacity

scripts/
├── simulate.ts                    # Load simulator: 100 moving riders + 200 orders, invariant assertions
└── smoke-live.ts                  # End-to-end live URL smoke test covering every required contract hook
```

---

## 3. End-to-End Order Lifecycle

```mermaid
sequenceDiagram
    participant Cust as Customer
    participant Rest as Restaurant
    participant Pay as Payment Provider
    participant API as Fastify API
    participant PG as PostgreSQL
    participant Q as BullMQ Queue
    participant W as Dispatch Worker
    participant R as Redis
    participant Rider as Rider

    Cust->>API: POST /api/orders (Idempotency-Key)
    API->>PG: TX: INSERT orders(PLACED) + order_events + idempotency_keys
    API-->>Cust: 201 { id, status: "PLACED", total }

    Pay->>API: POST /api/payments/webhook (X-Signature)
    API->>API: Verify HMAC-SHA256 on raw Buffer + timestamp window
    API->>PG: TX: INSERT payment_events(PK) + check amount + UPDATE ACCEPTED
    API->>R: PUBLISH order:{id}:events (status_changed)

    Rest->>API: POST /api/orders/:id/status { status: "READY" }
    API->>PG: TX: FOR UPDATE -> READY + order_events
    API->>R: ZADD surge:demand:{cell} + PUBLISH status_changed
    API->>Q: Enqueue assign-order (post-COMMIT)

    Q->>W: Process assign-order
    W->>R: GEOSEARCH riders:geo (progressive radius 3->6->12->25km)
    W->>PG: Filter capacity, batch compatibility, TX: INSERT dispatch_offers(PENDING, +30s)
    W->>Q: Enqueue delayed offer-timeout (+30s)
    W->>R: PUBLISH offer_created

    Rider->>API: GET /api/riders/:id/offers
    API-->>Rider: { offers: [{ offer_id, order_id, ... }] }

    Rider->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>PG: TX: Lock orders -> riders -> offers (FOR UPDATE)
    API->>PG: Verify PENDING + expires_at > NOW() + unassigned + active < capacity
    API->>PG: UPDATE offer ACCEPTED, order rider_id, rider active_orders + 1
    API->>R: SADD rider:orders:{riderId} orderId
    API->>R: PUBLISH rider_assigned + eta_updated

    Rider->>API: POST /api/riders/:id/location (every 5s)
    API->>R: Pipeline: GEOADD + ZADD + HSET + SMEMBERS
    API->>R: PUBLISH location_updated + eta_updated (to SSE subscribers)

    Rider->>API: POST /api/orders/:id/status { status: "PICKED_UP" }
    Rider->>API: POST /api/orders/:id/status { status: "DELIVERED" }
    API->>PG: TX: UPDATE DELIVERED + active_orders - 1
    API->>R: SREM rider:orders:{riderId} orderId
```

---

## 4. Data Model & Database Invariants

```mermaid
erDiagram
    users ||--o{ restaurants : owns
    users ||--o| riders : profile
    users ||--o{ orders : places
    users ||--o{ idempotency_keys : scopes
    restaurants ||--o{ orders : fulfills
    riders ||--o{ orders : assigned_to
    orders ||--o{ order_events : audits
    orders ||--o{ payment_events : records
    orders ||--o{ dispatch_offers : offered_for
    riders ||--o{ dispatch_offers : receives

    riders {
        uuid id PK
        uuid user_id UK
        int capacity "CHECK >= 1"
        int active_orders "CHECK 0..capacity"
        boolean is_online
        double last_lat
        double last_lng
        timestamptz last_seen_at
    }

    orders {
        uuid id PK
        uuid customer_id FK
        uuid restaurant_id FK
        uuid rider_id FK "nullable"
        text status "PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED"
        text payment_status "PENDING|PAID|FAILED"
        numeric total "CHECK >= 0"
        numeric surge_multiplier
        double dropoff_lat
        double dropoff_lng
    }

    dispatch_offers {
        uuid id PK
        uuid order_id FK
        uuid rider_id FK
        text status "PENDING|ACCEPTED|REJECTED|EXPIRED|CANCELLED"
        int attempt
        timestamptz expires_at
        uuid batch_of_order_id FK "nullable"
    }

    payment_events {
        text event_id PK "Replay guard"
        uuid order_id FK
        text event_type
        numeric amount
    }

    idempotency_keys {
        uuid user_id PK
        text key PK
        text request_hash
        int status_code
        jsonb response_body
    }
```

### Database-Enforced Guarantees (`src/db/migrations/001_init.sql`)

- **`uq_dispatch_offers_pending_order`:** `UNIQUE (order_id) WHERE status = 'PENDING'` — mathematically prevents two simultaneous active offers for the same order.
- **`uq_dispatch_offers_accepted_order`:** `UNIQUE (order_id) WHERE status = 'ACCEPTED'` — mathematically prevents double assignment even if application code were bypassed.
- **`riders` CHECK constraint:** `CHECK (active_orders >= 0 AND active_orders <= capacity)` — guarantees no rider can ever exceed carrying capacity.
- **`idempotency_keys` composite PK:** `(user_id, key)` — stops duplicate order creation under concurrent retries.
- **`payment_events` PK:** `event_id` — makes payment webhook replay deduplication atomic.
- **`idx_orders_unassigned_ready`:** partial index on `(status, rider_id, ready_at) WHERE status = 'READY' AND rider_id IS NULL` — keeps the 15s recovery sweeper cheap as order history grows.

---

## 5. Redis Data Structures & Key Schema

| Key | Type | Complexity | Purpose |
| --- | --- | --- | --- |
| `riders:geo` | `GEO` (ZSET) | `O(log N)` write / search | Spatial index of online riders for `GEOSEARCH ... BYRADIUS`. |
| `riders:seen` | `ZSET` | `O(log N + K)` sweep | Score = epoch ms of last ping; swept every 10s for riders silent > 60s. |
| `rider:meta:{riderId}` | `Hash` | `O(1)` | Latest `lat`, `lng`, `speed_kmh`, `heading`, `last_seen_ms`, `online`. |
| `rider:orders:{riderId}` | `Set` | `O(1)` | Active assigned order IDs for targeted SSE location fan-out. |
| `order:{orderId}:events` | `Pub/Sub` | `O(subscribers)` | Live event channel multiplexed over a single Redis subscriber socket. |
| `surge:demand:{cell}` | `ZSET` | `O(log N)` | Rolling 2-minute window of `READY` orders per ~2 km grid cell (`geoCellKey`). |
| BullMQ `dispatch:*` | Queue keys | — | Immediate `assign-order` and delayed `offer-timeout` jobs (`maxRetriesPerRequest: null`). |
| Rate limit keys | `@fastify/rate-limit` | `O(1)` | Per-actor sliding/fixed counters keyed by `user:{sub}`, `loc:{riderId}`, or `ip:{ip}`. |

---

## 6. Core Engineering Deep Dives

### 6.1 Order State Machine & Idempotency (`src/modules/orders/`)

Legal transitions enforced inside `SELECT ... FOR UPDATE OF o` transactions:

- `PLACED → ACCEPTED` *(only when `payment_status === 'PAID'`; restaurant owner or admin)*
- `PLACED → CANCELLED` *(customer owner, restaurant owner, or admin)*
- `ACCEPTED → READY` *(restaurant owner or admin; enqueues dispatch post-commit)*
- `ACCEPTED → CANCELLED` *(restaurant owner or admin)*
- `READY → PICKED_UP` *(assigned rider or admin)*
- `READY → CANCELLED` *(restaurant owner or admin; cancels pending offers and releases assigned rider)*
- `PICKED_UP → DELIVERED` *(assigned rider or admin; decrements `active_orders` and clears Redis active set)*
- `DELIVERED` and `CANCELLED` are terminal.

**Idempotent `POST /api/orders`:**
1. Requires non-empty `Idempotency-Key` header.
2. Computes SHA-256 hash of canonical request fields (`restaurant_id`, `items`, `total`, `dropoff_lat`, `dropoff_lng`).
3. Fast-path lookup in `idempotency_keys`; same hash replays exact response with `X-Idempotent-Replay: true`, different hash returns `409 IDEMPOTENCY_KEY_CONFLICT`.
4. Concurrent identical requests race into the transaction; the loser catches PostgreSQL `23505`, reads the winner's committed row, and returns the exact same `order.id`.

### 6.2 Payment Webhook Security (`src/modules/payments/routes.ts`)

Registered inside an **encapsulated Fastify plugin** that calls `removeContentTypeParser('application/json')` and installs a raw `Buffer` parser strictly for `POST /api/payments/webhook`.

1. **Signature parsing:** Expects `X-Signature: t=<unix_seconds>,v1=<64-hex>`. Missing or malformed → `401 INVALID_SIGNATURE`.
2. **Timestamp replay guard:** Rejects `|now - t| > WEBHOOK_TOLERANCE_SECONDS` (default ±300s) → `401 SIGNATURE_EXPIRED`.
3. **Constant-time verification:** Computes `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "${t}.${rawBody}")` over exact wire bytes (never re-serialized JSON) and compares via `crypto.timingSafeEqual`.
4. **Atomic event deduplication:** Inserts `event_id` into `payment_events` inside the DB transaction; duplicate `23505` returns `200 { received: true, duplicate: true }` with `X-Idempotent-Replay: true` and zero state mutation.
5. **Amount & state transition:** Verifies `|order.total - data.amount| <= 0.01`, marks `payment_status = 'PAID'`, and transitions `PLACED → ACCEPTED` atomically.

### 6.3 High-Frequency Rider Locations & Offline Detection (`src/modules/riders/service.ts`)

- **Hot path (`POST /api/riders/:id/location`):** Executes a single pipelined Redis call (`GEOADD` + `ZADD` + `HSET` + `SMEMBERS`). Zero PostgreSQL write per 5s ping.
- **Targeted fan-out:** Only queries order coordinates and publishes `location_updated` + `eta_updated` if the rider has active assigned order IDs in `rider:orders:{riderId}`.
- **Dirty flush:** Background timer every 15s batch-updates PostgreSQL `riders` coordinates in a single `UPDATE ... FROM (VALUES ...)` query.
- **Dual offline detection (`RIDER_OFFLINE_SECONDS = 60`):**
  1. *Read-time filter* inside `getNearbyOnlineRiders()` checks `meta.online === '1' && last_seen_ms >= now - 60_000`.
  2. *10s ZSET sweeper* removes stale riders from `riders:geo` and `riders:seen`, sets `online=0` in Redis and `is_online=FALSE` in Postgres, marks their `PENDING` offers `EXPIRED`, and re-enqueues dispatch.

### 6.4 Async Dispatch & 3-Layer Concurrency Defense (`src/modules/dispatch/engine.ts`)

**Offer creation (`assign-order` worker):**
- Triggered post-COMMIT on `ACCEPTED → READY` (plus a 15s recovery sweeper catches any stuck unassigned `READY` orders).
- Progressive radius search: `3 km → 6 km → 12 km → 25 km`.
- Excludes offline riders, riders who already rejected/expired for this order, and riders where `active_orders + pending_offers >= capacity`.
- Ranks eligible candidates with `scoreCandidateRider()` (distance + load fairness + batch bonus + surge pressure).
- Locks `orders` row `FOR UPDATE`, expires stale pending offers, inserts `dispatch_offers` (`PENDING`, `expires_at = NOW() + 30s`), commits, then schedules delayed BullMQ `offer-timeout` job (+30s).

**Accepting an offer (`POST /api/riders/:id/offers/:offerId/accept`):**
Three independent layers prevent double assignment and over-capacity:
1. **Deterministic row-lock ordering:** Always locks `orders` → `riders` → `dispatch_offers` with `FOR UPDATE` to eliminate deadlocks.
2. **In-lock invariant checks (using Postgres DB clock):**
   - `offer.rider_id === :id`
   - `offer.status === 'PENDING'`
   - `offer.expires_at > NOW()` *(handles late accepts even before the delayed BullMQ timeout job runs)*
   - `order.status === 'READY' && order.rider_id === null`
   - `rider.active_orders < rider.capacity`
3. **Database constraints:** Partial unique indexes (`uq_dispatch_offers_pending_order`, `uq_dispatch_offers_accepted_order`) and `CHECK (active_orders <= capacity)`.

**Accept-after-timeout behavior:**
- If timeout job ran first → offer is `EXPIRED` → `409 OFFER_EXPIRED`.
- If rider beats the timeout job → DB-clock check `expires_at <= NOW()` catches it → marks offer `EXPIRED` → `409 OFFER_EXPIRED`.
- Delayed timeout job is idempotent: if the offer is already `ACCEPTED`, `REJECTED`, or `CANCELLED`, it is a safe no-op.

### 6.5 Bonus Features: Surge Awareness, Batching & Rate Limiting

- **Surge (`src/modules/dispatch/scoring.ts`):** Rolling 2-minute demand (`surge:demand:{cell}`) vs online riders within 3 km produces `surge_multiplier` (`1.0x` to `2.0x`), exposed via `GET /api/dispatch/surge?lat=&lng=` and stored on offers/orders.
- **2-order batching (`findCompatibleBatchOrder`):** Eligible only when `capacity >= 2` and `active_orders === 1`. Matches if restaurant distance ≤ `1.5 km` AND (dropoff distance ≤ `2.5 km` OR heading delta ≤ `45°`), granting a `-1.2` score bonus and storing `batch_of_order_id`. Reuses the exact same atomic accept transaction so capacity can never be exceeded.
- **Rate limiting (`src/plugins/rate-limit.ts`):** Redis-backed global limiter keyed by verified JWT `sub` / `rider_id` (falling back to IP). High-frequency rider routes (`/location`, `/offers`, `/accept`, `/reject`) allow `600 req/min`. `/health`, `/docs`, `/api/eval/*`, and `/api/payments/webhook` are allowlisted. Always returns HTTP `429 RATE_LIMITED`.

### 6.6 Realtime SSE Tracking & Dynamic ETA (`src/modules/tracking/routes.ts`, `src/lib/geo.ts`)

- Authenticates via `Authorization: Bearer <jwt>` or `?token=<jwt>` (for browser `EventSource`).
- Uses a **single shared Redis subscriber connection** multiplexed through a Node `EventEmitter` map, so 1,000 concurrent SSE clients require only 1 Redis subscription socket.
- Immediately flushes `event: snapshot` with order state, rider location, restaurant/dropoff coords, and ETA.
- Streams `status_changed`, `offer_created`, `offer_expired`, `rider_assigned`, `location_updated`, and `eta_updated`, plus `: keepalive` every 15s and `X-Accel-Buffering: no`.
- Cleans up listeners and decrements channel refcounts on socket `close`/`aborted`.
- **ETA model:** Haversine distance × `1.3` city road factor ÷ clamped speed (`[12, 40] km/h`, default `22 km/h`) + phase buffer (`480s` preparing, `120s` pickup, `0s` transit), with `0s` for `DELIVERED`/`CANCELLED`.

### 6.7 Grounded AI Support & Delay Classifier (`src/modules/support/`)

Read-only tool functions strictly query live PostgreSQL and Redis state (scoped to the authorized `order_id`):
- `get_order_status(order_id)`
- `get_order_timeline(order_id)`
- `get_dispatch_info(order_id)`
- `get_rider_eta(order_id)`

**Execution modes for `POST /api/support/ask`:**
- When `GEMINI_API_KEY` is configured: runs a Gemini function-calling loop (up to 4 rounds) with a system prompt forbidding any status/ETA not present in tool responses (`model_mode: "llm_tool_call"`).
- When `GEMINI_API_KEY` is unset or the external API times out/errors: returns a strictly grounded deterministic template constructed from those same tool outputs (`model_mode: "deterministic_fallback"`).

**Ops delay classifier (`GET /api/ops/delays`, admin only):** Classifies active orders into `ON_TIME`, `PAYMENT_PENDING`, `RESTAURANT_PREP_DELAY`, `NO_RIDER_NEARBY`, `OFFER_TIMEOUTS`, `RIDER_OFFLINE`, `RIDER_EN_ROUTE_DELAY`, `CANCELLED`, or `DELIVERED` with supporting evidence arrays.

### 6.8 Request Parsing Compatibility (`src/app.ts`)

The root Fastify instance registers a custom `application/json` parser that treats empty/whitespace bodies as `undefined` (preventing Fastify's `FST_ERR_CTP_EMPTY_JSON_BODY` `400` error when clients send `Content-Type: application/json` with no body on action endpoints like `POST .../accept` or `.../reject`). Required body schemas on routes like `POST /api/orders` still validate cleanly, and `paymentWebhookPlugin` overrides it strictly within its encapsulated scope with a raw `Buffer` parser.

---

## 7. API Endpoints Summary

| Method & Path | Auth / Role | Rate Limit | Notes |
| --- | --- | --- | --- |
| `GET /health` | Public | Exempt | Checks Postgres + Redis readiness |
| `GET /docs` | Public | Exempt | OpenAPI 3.0 Swagger UI |
| `POST /api/auth/register` | Public | Global | Creates user + rider/restaurant profile |
| `POST /api/auth/login` | Public | Global | Returns JWT + profile |
| `POST /api/orders` | `customer`, `admin` | 120/min/user | Requires `Idempotency-Key` |
| `GET /api/orders/:id` | Owner / assigned / `admin` | 120/min/user | Returns `id`, `status`, `total`, timeline |
| `POST /api/orders/:id/status` | Role-gated per transition | 120/min/user | Atomic state machine + dispatches on `READY` |
| `POST /api/payments/webhook` | HMAC `X-Signature` | Exempt | Raw-body verification + replay guard |
| `POST /api/riders/:id/location` | Matching `rider`, `admin` | 600/min/rider | Hot-path Redis GEO ping |
| `GET /api/riders/:id/offers` | Matching `rider`, `admin` | 600/min/rider | Exact hook: `{ offers: [{ offer_id, order_id, ... }] }` |
| `POST /api/riders/:id/offers/:offerId/accept` | Matching `rider`, `admin` | 600/min/rider | Accepts empty JSON body; 3-layer race safety |
| `POST /api/riders/:id/offers/:offerId/reject` | Matching `rider`, `admin` | 600/min/rider | Immediately triggers next dispatch attempt |
| `GET /api/orders/:id/track` | Owner / assigned / `admin` | 120/min/user | SSE stream (Bearer or `?token=`) |
| `GET /api/dispatch/surge?lat=&lng=` | Public | 120/min | Rolling 2-min surge multiplier |
| `POST /api/support/ask` | Owner / `admin` | 120/min/user | Grounded AI support + delay code |
| `GET /api/ops/delays` | `admin` | 120/min/user | Active orders grouped by delay code |
| `POST /api/eval/actors` | Public (env-flagged) | Exempt | Enabled only when `ENABLE_EVAL_HOOKS=true` |

---

## 8. Production Deployment & Cloud Compatibility

- **Container build (`Dockerfile`):** Multi-stage `node:20-alpine` build compiles TypeScript (`npm run build` also copies `src/db/migrations` → `dist/db/migrations`), installs production-only dependencies (`npm ci --omit=dev`), and runs `node dist/server.js`. Zero devDependencies (e.g., no `pino-pretty`) are loaded at runtime.
- **Networking:** Binds to `0.0.0.0` and `Number(process.env.PORT) || env.PORT || 3000`.
- **Managed PostgreSQL (`src/db/pool.ts`):** Keeps local `postgres://` non-TLS; automatically configures safe SSL (`{ rejectUnauthorized: false }`) and strips `channel_binding` / conflicting `sslmode` params for Neon and managed hosts while preserving strict CA checks for `sslmode=verify-full|verify-ca`.
- **Managed Redis (`src/redis/client.ts`):** Automatically configures `tls: { servername }` on all three `ioredis` clients (command, subscriber, BullMQ) whenever `REDIS_URL` starts with `rediss://` (e.g., Upstash). Keeps non-TLS `redis://` working locally and preserves `maxRetriesPerRequest: null` for BullMQ.
- **Observability & shutdown:** Logs safe startup diagnostics (host, port, DB/Redis SSL/TLS flags — never secrets), emits full `AggregateError`/stack details on fatal startup errors, and performs graceful `SIGINT`/`SIGTERM` shutdown of HTTP server, BullMQ worker, sweep intervals, Redis, and PostgreSQL pool.
- **Healthcheck (`railway.json`, `render.yaml`):** `GET /health` verifies live PostgreSQL and Redis connectivity.

---

## 9. Verification & Scaling Path

### Verified Locally
- **Unit & config tests (`tests/unit.test.ts`):** 16 tests covering state machine, HMAC forgery/tampering/expiry, geo/ETA, batching/surge, delay classifier, Neon SSL / `channel_binding`, and Upstash `rediss://` TLS.
- **Contract tests (`tests/app-contract.test.ts`):** Validates OpenAPI 3.0 routes, unified error envelope, empty-body JSON POST on `/accept`, and raw-whitespace HMAC preservation on `/api/payments/webhook`.
- **Concurrency integration tests (`tests/dispatch-race.test.ts`):** Against live Postgres & Redis — concurrent `Idempotency-Key` creation, 20-way parallel accept on one offer, accept-after-timeout expiry, rider capacity cap under 5 concurrent offers, and offline sweep.
- **End-to-end smoke (`scripts/smoke-live.ts`):** Exercises `/health`, `/docs`, `/api/eval/actors`, idempotency, webhook forgery/valid/replay, async dispatch, `/offers`, `/accept`, SSE snapshot, AI support, and full lifecycle.
- **Load simulator (`scripts/simulate.ts`):** 100 moving riders + 200 concurrent orders completed **200/200 created, paid, ready, assigned, and delivered in 37.2s** with **0 double assignments**, **0 capacity violations**, and **0 `500` errors**.

### What We Would Evolve at 10x Scale (500k+ Orders/Day)
1. **Transactional outbox table** for `ACCEPTED → READY` → BullMQ publishing, eliminating even the tiny post-commit enqueue crash window (currently covered by the 15s recovery sweeper).
2. **Split API and worker deployments** from the same codebase so SSE connections, ingestion API, and dispatch workers scale horizontally on independent CPU/memory profiles.
3. **Read replicas / partitioning** for `order_events` and `dispatch_offers` archival, plus TTL retention on `idempotency_keys` and `payment_events`.
4. **Redis Cluster / Streams** for geo-sharded rider ingestion across multiple cities and consumer-group location persistence.
5. **Prometheus/OpenTelemetry metrics** tracking dispatch latency p50/p95/p99, offer acceptance/timeout ratio, SSE fan-out lag, and DB lock contention.
