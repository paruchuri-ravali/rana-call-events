# RANA AI — Call Events Service

Receives call-completed webhooks from a phone-call provider, stores each call
exactly once, keeps per-workspace usage, and forwards signed webhooks to
customer endpoints with retries and a dead-letter queue.

> **Status: Phases 0–7 implemented.** Signed provider webhooks, call
> processing, usage ledger, customer delivery with retries, DLQ and replay, and
> database-enforced tenant isolation (row-level security). Phase 8 (final docs,
> demo script, full failure-path suite) is in progress. This README is extended
> in each phase.

## Stack

| Concern | Choice |
|---|---|
| Runtime | Node.js ≥ 22, TypeScript (strict, ESM) |
| HTTP | Hono + `@hono/node-server` |
| Database | PostgreSQL 18, Drizzle ORM (`postgres.js` driver) |
| Validation | Zod |
| Logging | Pino (JSON, centralized redaction) |
| Tests | Vitest (unit + integration against real PostgreSQL) |
| Local infra | Docker Compose |

## Quick start

Prerequisites: Node.js ≥ 22, npm, Docker with Compose.

```bash
# 1. Install dependencies
npm install

# 2. Start PostgreSQL (host port 5433, includes a separate test database)
npm run db:up

# 3. Environment defaults (already created for the local demo)
cp .env.example .env

# 4. Apply migrations and load development seed data
npm run db:migrate
npm run db:seed

# 5. Run the service
npm run dev

# 6. Verify
curl -s localhost:3000/health
curl -s localhost:3000/ready
```

Expected:

```json
{"status":"ok","service":"rana-call-events","version":"0.1.0","uptime_seconds":2}
{"status":"ready","checks":{"database":"up"},"duration_ms":3}
```

## Scripts

| Script | Purpose |
|---|---|
| `npm run dev` | Watch mode via `tsx` |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run the compiled build |
| `npm run typecheck` | Typecheck `src/` **and** `tests/` |
| `npm test` | Unit tests (no database needed) |
| `npm run test:integration` | Integration tests (needs `npm run db:up`) |
| `npm run test:all` | Both suites |
| `npm run db:generate` | Diff `src/db/schema` into a new SQL migration in `drizzle/` |
| `npm run db:migrate` | Apply pending migrations (idempotent) |
| `npm run db:seed` | Load development data; refuses to run in production |
| `npm run db:up` / `db:down` / `db:reset` | Local PostgreSQL lifecycle |

## Configuration

All configuration is validated at boot by `src/config.ts`. The process refuses
to start with a readable list of invalid variables instead of failing later.

| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` | `development` | `development` \| `test` \| `production` |
| `PORT` | `3000` | |
| `DATABASE_URL` | — | **required**, `postgres://` only |
| `DATABASE_POOL_MAX` | `10` | |
| `DATABASE_SSL` | `false` | |
| `API_KEY_PEPPER` | — | **required**, ≥ 32 chars; HMAC key for API-key digests |
| `SECRET_ENCRYPTION_KEY` | — | **required**, base64 of 32 random bytes (AES-256-GCM) |
| `WEBHOOK_MAX_BODY_BYTES` | `262144` | hard cap on an inbound provider webhook body |
| `WEBHOOK_SIGNATURE_TOLERANCE_SECONDS` | `300` | allowed clock skew / replay window for `t` |
| `LOG_LEVEL` | `info` | |
| `READINESS_TIMEOUT_MS` | `2000` | |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | |
| `TEST_DATABASE_URL` | — | tests only; never used by the server |

## Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Liveness. No database access. |
| `GET` | `/ready` | Readiness. Pings PostgreSQL with a timeout. |
| `POST` | `/v1/webhooks/providers/:provider/:externalAccountId` | Signed provider webhook ingestion. |

### Incoming provider webhook

```
POST /v1/webhooks/providers/demo/acct_acme_demo
Content-Type: application/json
X-Provider-Signature: t=1797242400,v1=14c77b8b...88f973

{
  "id": "evt_123",
  "type": "call.completed",
  "occurred_at": "2026-12-14T10:00:05.000Z",
  "sequence": "9007199254740993",
  "call": {
    "id": "call_abc",
    "direction": "inbound",
    "status": "completed",
    "from": "+15550000001",
    "to": "+15550000002",
    "started_at": "2026-12-14T10:00:00.000Z",
    "ended_at": "2026-12-14T10:02:00.000Z",
    "duration_seconds": 120
  }
}
```

The provider is resolved from the URL path and authenticated against the
encrypted signing secret on `provider_accounts`. The request body is never
allowed to select a workspace or provider account.

**Signature format.** `X-Provider-Signature` is Stripe-style:

```
t=<unix-seconds>,v1=<hex HMAC-SHA256>
```

The HMAC is computed over `t + "." + <exact raw request body bytes>`. The body
is verified before JSON parsing. The timestamp must be within
`WEBHOOK_SIGNATURE_TOLERANCE_SECONDS` of the server clock. A previous signing
secret is accepted during its configured rotation grace window.

```bash
BODY='{"id":"evt_123","type":"call.completed","occurred_at":"2026-12-14T10:00:05.000Z","sequence":"9007199254740993","call":{"id":"call_abc","direction":"inbound","status":"completed","from":"+15550000001","to":"+15550000002","started_at":"2026-12-14T10:00:00.000Z","ended_at":"2026-12-14T10:02:00.000Z","duration_seconds":120}}'
TS=$(date +%s)
SIG=$(printf '%s' "$TS.$BODY" | openssl dgst -sha256 -hmac "$PROVIDER_SIGNING_SECRET" -hex | awk '{print $2}')

curl -sS -X POST \
  "http://localhost:3000/v1/webhooks/providers/demo/acct_acme_demo" \
  -H "content-type: application/json" \
  -H "x-provider-signature: t=$TS,v1=$SIG" \
  --data "$BODY"
```

Success responses:

| Situation | Status | Body |
|---|---|---|
| New event | `202` | `{"status":"accepted","event_id":"…","duplicate":false}` |
| Failed event requeued on the same row | `202` | `{"status":"accepted","event_id":"…","duplicate":true,"retried":true}` |
| Duplicate of a received/processing/processed event | `200` | `{"status":"duplicate","event_id":"…","duplicate":true}` |

Errors use one envelope:

```json
{
  "error": {
    "code": "invalid_signature",
    "message": "Invalid signature",
    "retryable": false,
    "request_id": "0f3c…"
  }
}
```

| Condition | Status | Code |
|---|---|---|
| Unknown or disabled provider account | `404` | `not_found` |
| Missing, malformed, stale or mismatched signature | `401` | `invalid_signature` |
| Missing/wrong `Content-Type`, non-identity `Content-Encoding` | `415` | `unsupported_media_type` |
| Body above `WEBHOOK_MAX_BODY_BYTES` | `413` | `payload_too_large` |
| Empty or malformed JSON | `400` | `malformed_json` |
| Payload fails validation | `400` | `invalid_payload` |
| Event type other than `call.completed` | `422` | `unsupported_event_type` |
| Database unavailable / transient | `503` | `service_unavailable` |

Duplicate and retry handling is idempotent: `UNIQUE (provider_account_id,
provider_event_id)` guarantees one row per provider event. A retry of a `failed`
row rewrites the payload and requeues the same row without resetting
`attempt_count`; `received`, `processing` and `processed` rows are never
modified by an incoming delivery.

Every response carries `x-request-id`; the same id appears in every log line for
that request.

## Database schema (Phase 1)

Eight tables, all keyed by UUID and owned by a workspace:

```
workspaces
├── api_keys                (hashed keys only)
├── provider_accounts        (encrypted provider signing secrets)
│   ├── provider_events      (inbound webhook records, idempotent per account)
│   │   └── calls            (one row per provider call, revisioned)
│   │       └── usage_records          (one canonical row per call)
│   │           └── usage_corrections  (append-only audit trail)
└── webhook_endpoints        (encrypted delivery secrets)
```

Key guarantees enforced by the database, not only by application code:

- **Idempotent ingestion** — `UNIQUE (provider_account_id, provider_event_id)`
  makes a replayed webhook collide instead of creating a second call.
- **Call identity** — `UNIQUE (provider_account_id, provider_call_id)`.
- **Workspace isolation** — every tenant-owned table carries `workspace_id`,
  and composite foreign keys such as
  `calls(workspace_id, provider_account_id) → provider_accounts(workspace_id, id)`
  make a cross-workspace reference impossible. A test verifies that every
  composite foreign key has a matching parent unique index.
- **Ordering values are `bigint` end to end** — Drizzle's `mode: "bigint"` and
  `src/lib/sequence.ts` mean a provider sequence above `2^53-1` is never
  silently rounded to a different number.
- **Usage invariant** — `base_duration_seconds + SUM(delta_seconds) = duration_seconds`.
  Corrections are append-only; `delta_seconds` is a generated column, and
  `UNIQUE (usage_record_id, source_event_id)` plus
  `UNIQUE (usage_record_id, source_sequence)` make replays and stale sequences
  harmless.
- **Retryable failures** — a failed event keeps its row
  (`status = 'failed'`, `attempt_count` retained) so it can be claimed again.
  `status = 'processed'` requires `processed_at`, and `status = 'processing'`
  requires a lease in `locked_until`.
- **`updated_at` is always truthful** — a `set_updated_at()` trigger covers every
  mutable table, including rows changed by raw SQL.

### Migrations

Migrations are generated, reviewed and committed:

```bash
# after changing src/db/schema
npm run db:generate     # writes drizzle/NNNN_*.sql + meta snapshot
npm run db:migrate      # applies pending migrations; safe to run repeatedly
```

`src/db/migrate.ts` is the runtime runner; it uses Drizzle's
`__drizzle_migrations` table and never applies schema changes on process start.

### Development seed

`npm run db:seed` inserts two workspaces (`acme`, `globex`) with:

- fixed UUIDs, so demos and tests are reproducible;
- development API keys (printed once, stored only as HMAC digests);
- provider accounts whose signing secrets are AES-256-GCM encrypted;
- local webhook endpoints, one per workspace, with encrypted secrets.

The seed is idempotent (`ON CONFLICT DO NOTHING`) and aborts when
`NODE_ENV=production`. The seeded credentials are public by design and exist
only for local development.

## Project structure

```
src/
  config.ts                 env schema, fail-fast loading
  server.ts                 process lifecycle, graceful shutdown
  db/client.ts              PostgreSQL pool + Drizzle client
  db/schema/index.ts        all eight tables, constraints and indexes
  db/repositories/          SQL persistence (provider events)
  db/migrate.ts             migration runner (npm run db:migrate)
  db/seed.ts                idempotent development seed data
  db/seed-cli.ts            seed command wrapper (npm run db:seed)
  http/app.ts               app wiring, error envelope, 404
  http/middleware/          request id + child logger
  http/routes/health.ts     /health, /ready
  http/routes/provider-webhooks.ts  inbound webhook edge
  webhooks/signature.ts     raw-body HMAC verification
  webhooks/payload.ts       Zod envelope + call.completed validation
  webhooks/service.ts       account resolution, verification, persistence
  lib/body.ts               bounded raw-body reader
  lib/datetime.ts           strict ISO-8601 timestamp validation
  lib/crypto.ts             API-key HMAC, AES-256-GCM secret envelopes
  lib/sequence.ts           bigint-safe provider sequence parsing
  lib/errors.ts             typed AppError, safe error serialization
  lib/logger.ts             Pino + redaction rules
  lib/redact.ts             phone masking, safe DB description
  lib/timeout.ts            bounded awaits
drizzle/                    committed SQL migrations + snapshots
tests/
  unit/                     config, crypto, sequences, logger, HTTP behaviour
  integration/              schema constraints, seed, readiness, webhook ingestion
  helpers/                  test database and fixture helpers
docker/initdb/              creates the isolated test database
```

## Phase 0 design decisions

- **Fail fast on config.** A missing `DATABASE_URL` is a startup error, not a
  2 a.m. 500. Zod also converts `"8080"` to `8080` and `"true"` to `true`, so
  handlers never parse strings.
- **Liveness ≠ readiness.** `/health` never touches PostgreSQL, so a database
  blip doesn't get healthy processes killed. `/ready` does, with a timeout.
- **Injected dependencies, not singletons.** `createApp()` receives its config,
  logger and database check. Unit tests run with no database and no log noise.
- **Errors are typed and boring.** `AppError` carries code, status and
  `retryable`. Unknown errors become a generic 500; the real cause is logged,
  never returned.
- **Redaction is centralized.** Pino redacts authorization headers, signatures,
  secrets, API keys and phone fields. `maskPhone()` exists for domain logs, and
  `describeDatabase()` is used instead of ever printing a connection string.
- **Graceful shutdown.** `SIGTERM`/`SIGINT` stop accepting connections, drain,
  close the pool, and force-exit after `SHUTDOWN_TIMEOUT_MS`.

## Phase 1 design decisions

- **Constraints in the database, not just in code.** Duplicate webhooks, duplicate
  calls, cross-workspace references and invalid state transitions are rejected
  by PostgreSQL, so a bug in one code path cannot corrupt the ledger.
- **`text` + `CHECK` instead of PostgreSQL enums.** Adding a status is an
  ordinary `ALTER`, not a type migration.
- **`bigint` stays `bigint`.** Provider sequences are `mode: "bigint"`, parsed
  through `src/lib/sequence.ts`, and serialized as decimal strings. A JSON
  number is accepted only when it is a safe integer.
- **Two kinds of secret, two mechanisms.** API keys only need verification →
  HMAC-SHA256 with a server pepper. Provider/endpoint secrets must be used for
  signing → AES-256-GCM envelope with a key that never lives in the database.
- **Append-only corrections.** `usage_corrections` has no `updated_at`, no
  delete path in application code, and a generated `delta_seconds`. History can
  be audited, and the canonical duration can always be recomputed.
- **Safe seeds.** Fixed UUIDs and obviously fake credentials, idempotent inserts,
  and a hard refusal to run in production.

## Phase 2 design decisions

- **Verify bytes, not objects.** The signature is checked against the exact raw
  request body before `JSON.parse`. Re-serializing parsed JSON would change
  whitespace and key order, and a body modified after signing would pass.
- **Account from the URL, workspace from the database.** The path identifies the
  provider account; the workspace comes from that authenticated row. The body
  cannot choose either, and injected `workspace_id` fields are stripped.
- **Idempotency is a database guarantee.** `INSERT … ON CONFLICT DO NOTHING`
  creates at most one row per `(provider_account_id, provider_event_id)`. A
  concurrent duplicate classifies as a duplicate instead of failing or
  duplicating work.
- **Retries rewrite the failed row atomically.** One conditional `UPDATE` sets
  the new payload, timestamps and sequence and moves `failed → received`.
  `attempt_count` is preserved for Phase 3 claim fencing; `received`,
  `processing` and `processed` rows never match the guard.
- **Bounded input.** `content-length` is checked first, and the stream is counted
  chunk by chunk. Signature headers, candidate signatures and path identifiers
  are length/format bounded.
- **Strict timestamps.** A dedicated parser rejects impossible calendar dates and
  offsets outside `-12:00 … +14:00` instead of relying on JavaScript's rollover
  behaviour.
- **Auth before parsing.** JSON decoding and Zod validation only run after the
  signature succeeds. Unauthenticated bodies never reach the parser.
- **No raw body storage.** The validated, stripped payload is stored; the signed
  bytes exist only for the lifetime of the request.

## Phase roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 | Foundation: config, logging, health, Docker, tests | ✅ |
| 1 | Schema, migrations, seed data | ✅ |
| 2 | Signed inbound provider webhooks: raw-body HMAC, idempotent persistence, retry-safe failed rows | ✅ |
| 3 | Call upsert and background event processing (claim fencing, no duplicate effects) | ✅ |
| 4 | Usage ledger with auditable late-event corrections, delivery outbox | ✅ |
| 5 | Signed delivery, retries, exponential backoff | ✅ |
| 6 | Dead-letter queue and audited replay with an atomic claim (no duplicate concurrent attempts) | ✅ |
| 7 | Strong isolation: RLS enforced for a non-superuser database role | ✅ |
| 8 | Docs, demo script, full failure-path test suite | 🚧 |

## Phase 7 design decisions: row-level security

Tenant isolation is enforced by PostgreSQL, not only by `WHERE workspace_id`
clauses in application code (migration `0004_row_level_security.sql`).

- **Role.** `rana_app` is `NOLOGIN`, non-superuser, `NOBYPASSRLS`, with
  least-privilege grants (no `DELETE`; `api_keys` and `workspaces` read-only;
  `usage_corrections` insert-only).
- **Policies.** Every tenant table has a `tenant_isolation` policy comparing
  `workspace_id` to `current_workspace_id()`, i.e. the transaction/session
  setting `app.workspace_id`. When it is unset the policies match nothing and
  writes are rejected (fail closed). `WITH CHECK` blocks inserting or moving
  rows into another tenant.
- **Request scoping.** After API-key authentication
  (`src/middlewares/middleware/api-key-auth.ts`) the rest of the request runs
  through `createScopedSql(...).inWorkspace(id, fn)` (`src/db/workspace-scope.ts`):
  one dedicated connection switched to `rana_app` with `app.workspace_id` set,
  reset (or the connection terminated) before it returns to the pool.
- **System paths stay unscoped.** Pre-auth API-key lookup, signed provider
  ingestion, the background worker and schedulers run as the connection role,
  which owns the tables and is not subject to the policies. They derive the
  workspace from a verified credential, never from request input.
- **Deployment.** The login role must be able to assume `rana_app`
  (`GRANT rana_app TO <login role>`); the migration does this for the role that
  runs it. Creating the role requires `CREATEROLE`; if infra pre-creates it, the
  migration skips creation.
- **Tests.** `tests/integration/rls.test.ts` covers cross-tenant reads, writes,
  forged inserts, fail-closed behaviour, transactions, pool-leak safety and the
  auth middleware; the existing HTTP integration suites run through the scoped
  client.

## Dashboard (React + Vite + Tailwind, free/local)

```bash
npm run db:up && npm run db:migrate && npm run db:seed
npm run dev                    # API on :3000
cd dashboard && npm install && npm run dev   # UI on :5173 (proxies /api → :3000)
```

Pages: Overview (success rate, status chart, activity), Live Demo, Events
(search + filters + payload), Calls, Deliveries, Retries, Dead Letter Queue,
Usage, Providers & Webhooks, Workspace. All data comes from the API; nothing is
hardcoded.

Dashboard API (all workspace-scoped by API key): `GET /v1/dashboard/stats`,
`/v1/events` (`status`, `q`, `event_type`, pagination), `/v1/events/:id`,
`/v1/calls`, `/v1/usage`, `/v1/workspace`, `/v1/provider-accounts`,
`/v1/dlq`, `/v1/customer-webhooks/{endpoints,deliveries}`. `/v1/workspace` and
`/v1/provider-accounts` never return key hashes or signing secrets.

See [DEMO.md](DEMO.md) for the step-by-step interview walkthrough.

### Example data on every page

The demo starts empty. When you want every page populated, click **Load examples
of every state** on the Live Demo page (or `POST /v1/demo/examples`, demo mode
only). Each example goes through the real pipeline. To load them automatically
on startup into workspaces that have no events, set
`DEMO_LOAD_EXAMPLES_ON_START=true` (default `false`; a restart adds nothing
twice):

| Example | Where to see it |
|---|---|
| Two successes (inbound and outbound) | Events, Calls, Usage, Deliveries (delivered) |
| Processing failed once, retry waiting | Retries |
| Failed five times, in the dead-letter queue | Dead Letter Queue (use **Replay**) |
| Pushed to the DLQ, replayed, processed again | Events (2 attempts) |
| Webhook fails twice, then delivered | Deliveries (3 attempts) |
| Webhook fails until the retry limit, dead-lettered | Deliveries (use **Replay**) |

The demo receiver (`POST /demo/receiver/:name`) fails on purpose for calls whose
id contains `_flaky` (first 2 attempts) or `_dead` (first 5). Retry delays for
customer webhooks are short in `.env` (`CUSTOMER_WEBHOOK_RETRY_BASE_DELAY_MS`,
`CUSTOMER_WEBHOOK_RETRY_INTERVAL_MS`) so these states appear within about 30
seconds.

### Live updates (no polling)

The dashboard does not poll. A screen loads its data when you open it, and the
API pushes a small "something changed" message over server-sent events
(`GET /v1/stream`, authenticated with the same API key, scoped to the caller's
workspace). It fires when a provider event is ingested, when the worker claims
or finishes it, and after any successful write (dashboard, Postman, scripts).
The dashboard then reloads what is on screen. A **Live** pill in the top bar
shows the connection state. The change bus is in-process
(`src/services/change-bus.ts`): a worker running as a separate process cannot
signal the API, so in that setup the screen updates on the next write or manual
refresh. Cross-process push would use Postgres `LISTEN/NOTIFY`.

## Postman collection

`postman/rana-call-events.postman_collection.json` exercises the whole flow
against a running API (`npm run dev`). Import it into Postman (the Desktop
Agent or desktop app is needed to reach `localhost`) or run it in a terminal:

```bash
npx newman run postman/rana-call-events.postman_collection.json --delay-request 2200
```

Folders run in order: health; signed inbound webhooks (new, duplicate, late,
stale, bad signature); dashboard reads; failures, DLQ and replay; customer
webhooks; tenant isolation with the second workspace's key (an Acme event id is
a 404, a missing key is a 401); demo helpers. The Body tab shows the real
payload. A pre-request script fills in the changing fields, signs the exact
body with HMAC-SHA256 (`<timestamp>.<body>`) and sets `X-Provider-Signature`;
the Console shows the final body and header. The keys and secrets in the
collection are the public development values printed by `npm run db:seed`.
