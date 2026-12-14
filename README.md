# RANA AI — Call Events Service

Receives call-completed webhooks from a phone-call provider, stores each call
exactly once, keeps per-workspace usage, and forwards signed webhooks to
customer endpoints with retries and a dead-letter queue.

> **Status: Phase 0 — foundation only.** The ingestion, delivery, retry, DLQ,
> replay and tenancy features are described in the approved architecture and
> land in the next phases. This README is extended in each phase.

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

# 4. Run the service
pnpm dev

# 5. Verify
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

## Project structure

```
src/
  config.ts                 env schema, fail-fast loading
  server.ts                 process lifecycle, graceful shutdown
  db/client.ts              PostgreSQL pool + Drizzle client
  http/app.ts               app wiring, error envelope, 404
  http/middleware/          request id + child logger
  http/routes/health.ts     /health, /ready
  lib/errors.ts             typed AppError, safe error serialization
  lib/logger.ts             Pino + redaction rules
  lib/redact.ts             phone masking, safe DB description
  lib/timeout.ts            bounded awaits
tests/
  unit/                     config, logger, redaction, HTTP behaviour
  integration/              live PostgreSQL readiness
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

## Phase roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 | Foundation: config, logging, health, Docker, tests | ✅ |
| 1 | Schema, migrations, seed data | ⏳ |
| 2 | Tenancy and API-key authentication | ⏳ |
| 3 | Signed inbound webhook ingestion; failed processing is marked retryable, never a successful duplicate | ⏳ |
| 4 | Call upsert, usage ledger with auditable late-event corrections, delivery outbox | ⏳ |
| 5 | Signed delivery, retries, exponential backoff | ⏳ |
| 6 | Dead-letter queue and audited replay with an atomic claim (no duplicate concurrent attempts) | ⏳ |
| 7 | Strong isolation: RLS enforced for a non-superuser database role | ⏳ |
| 8 | Docs, demo script, full failure-path test suite | ⏳ |
