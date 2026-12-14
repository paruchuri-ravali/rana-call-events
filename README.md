# RANA AI — Call Events Service

Receives call-completed webhooks from a phone-call provider, stores each call
exactly once, keeps per-workspace usage, and forwards signed webhooks to
customer endpoints with retries and a dead-letter queue.

> **Status: Phase 1 — database schema, migrations and dev seed.** Ingestion,
> delivery, retry, DLQ, replay and tenancy enforcement land in the next phases.
> This README is extended in each phase.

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

Prerequisites: Node.js ≥ 22, pnpm, Docker with Compose.

```bash
# 1. Install dependencies
pnpm install

# 2. Start PostgreSQL (host port 5433, includes a separate test database)
pnpm db:up

# 3. Environment defaults (already created for the local demo)
cp .env.example .env

# 4. Apply migrations and load development seed data
pnpm db:migrate
pnpm db:seed

# 5. Run the service
pnpm dev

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
| `pnpm dev` | Watch mode via `tsx` |
| `pnpm build` | Compile to `dist/` |
| `pnpm start` | Run the compiled build |
| `pnpm typecheck` | Typecheck `src/` **and** `tests/` |
| `pnpm test` | Unit tests (no database needed) |
| `pnpm test:integration` | Integration tests (needs `pnpm db:up`) |
| `pnpm test:all` | Both suites |
| `pnpm db:generate` | Diff `src/db/schema` into a new SQL migration in `drizzle/` |
| `pnpm db:migrate` | Apply pending migrations (idempotent) |
| `pnpm db:seed` | Load development data; refuses to run in production |
| `pnpm db:up` / `db:down` / `db:reset` | Local PostgreSQL lifecycle |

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
| `LOG_LEVEL` | `info` | |
| `READINESS_TIMEOUT_MS` | `2000` | |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | |
| `TEST_DATABASE_URL` | — | tests only; never used by the server |

## Endpoints (Phase 0)

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Liveness. No database access. |
| `GET` | `/ready` | Readiness. Pings PostgreSQL with a timeout. |

Errors use one envelope:

```json
{
  "error": {
    "code": "internal_error",
    "message": "An unexpected error occurred",
    "retryable": true,
    "request_id": "0f3c…"
  }
}
```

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
pnpm db:generate     # writes drizzle/NNNN_*.sql + meta snapshot
pnpm db:migrate      # applies pending migrations; safe to run repeatedly
```

`src/db/migrate.ts` is the runtime runner; it uses Drizzle's
`__drizzle_migrations` table and never applies schema changes on process start.

### Development seed

`pnpm db:seed` inserts two workspaces (`acme`, `globex`) with:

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
  db/migrate.ts             migration runner (pnpm db:migrate)
  db/seed.ts                idempotent development seed data
  db/seed-cli.ts            seed command wrapper (pnpm db:seed)
  http/app.ts               app wiring, error envelope, 404
  http/middleware/          request id + child logger
  http/routes/health.ts     /health, /ready
  lib/crypto.ts             API-key HMAC, AES-256-GCM secret envelopes
  lib/sequence.ts           bigint-safe provider sequence parsing
  lib/errors.ts             typed AppError, safe error serialization
  lib/logger.ts             Pino + redaction rules
  lib/redact.ts             phone masking, safe DB description
  lib/timeout.ts            bounded awaits
drizzle/                    committed SQL migrations + snapshots
tests/
  unit/                     config, crypto, sequences, logger, HTTP behaviour
  integration/              schema constraints, seed, live readiness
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

## Phase roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 | Foundation: config, logging, health, Docker, tests | ✅ |
| 1 | Schema, migrations, seed data | ✅ |
| 2 | Tenancy and API-key authentication | ⏳ |
| 3 | Signed inbound webhook ingestion; failed processing is marked retryable, never a successful duplicate | ⏳ |
| 4 | Call upsert, usage ledger with auditable late-event corrections, delivery outbox | ⏳ |
| 5 | Signed delivery, retries, exponential backoff | ⏳ |
| 6 | Dead-letter queue and audited replay with an atomic claim (no duplicate concurrent attempts) | ⏳ |
| 7 | Strong isolation: RLS enforced for a non-superuser database role | ⏳ |
| 8 | Docs, demo script, full failure-path test suite | ⏳ |
