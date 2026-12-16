# Interview demo guide (≈ 10 minutes)

Everything runs locally and free: PostgreSQL in Docker, the Hono API, and a
React dashboard. No paid services.

## Start

```bash
npm install && (cd dashboard && npm install)
npm run db:up && npm run db:migrate && npm run db:seed
npm run dev                       # terminal 1 → API  http://localhost:3000
cd dashboard && npm run dev       # terminal 2 → UI   http://localhost:5173
```

Open http://localhost:5173 and click **Acme Telecom** (one-click demo login;
dev builds only — it uses the public dev keys printed by `db:seed`).

## Script

| # | Show | Say |
|---|---|---|
| 1 | **Workspace** page | "Each customer is a workspace. The key resolves the tenant; only the key *prefix* is ever shown. PostgreSQL row-level security enforces isolation even if app code forgets a WHERE." |
| 2 | **Providers & Webhooks** | "Inbound: the provider's signed webhook URL, secret stored encrypted (last 4 only). Outbound: the customer endpoint we deliver to." |
| 3 | **Live Demo** → **Send sample event** | "A signed provider webhook, ingested through the real pipeline." Watch the lifecycle stepper (Received → Claimed → Processing → Processed) and the **Live activity** feed fill in. |
| 4 | **Re-send same event** | "Providers retry, so duplicates happen." Backend answers *duplicate* — no second call, no double billing, no second webhook. |
| 5 | Scroll to **Batch scenario** → run 10 calls | 15 webhooks: 10 calls, 3 duplicates, a newer update (same call → revision 2) and a stale one (ignored). The four stage tiles fill live, then the green **Result after processing** card. |
| 6 | **Events** → click a row | Drawer: lifecycle, processing history, original JSON payload, resulting call + usage, delivery attempts. Search by ID, filter by status/type. |
| 7 | **Calls**, **Usage**, **Deliveries** | Call detail; the audited usage correction (130s → 200s); signed customer webhook per call with HTTP status. |
| 8 | Live Demo → **Fail once** | Real `/fail` endpoint (what a worker calls on error). Status → *failed*, error recorded; see it on **Retries** as *Retryable*. |
| 9 | **To DLQ** | Five failures = retries exhausted. Appears on **Dead Letter Queue** as *Permanent*, with the failure reason. |
| 10 | **Replay** | Atomic, audited reset to *received*; the worker reprocesses it; it leaves the DLQ and shows *Processed*. |
| 11 | **Overview** | Success rate, activity and success-vs-failed charts, recent failures and system health reflect all of the above — all from live API data. |
| 12 | Switch workspace (sidebar, bottom-left) → **Globex Voice** | Acme's data is gone — tenant isolation. |

## If something goes wrong
- `npm run demo` runs the whole backend flow in the terminal (~10 s).
- Clean slate: `npm run db:reset && npm run db:migrate && npm run db:seed`.
- The "Simulate failure / Push to DLQ" buttons and one-click login only appear
  in dev builds (or `VITE_DEMO_MODE=true`).
- Outbound webhooks land on the built-in receiver
  `http://localhost:3000/demo/receiver/<name>` (needs `DEMO_TEST_EVENT_ENABLED=true`).

## Likely questions
- **Duplicates?** Unique `(provider_account, provider_event_id)`; re-sends return `duplicate`.
- **Two workers, one event?** `FOR UPDATE SKIP LOCKED` + lease + fence token; a stale worker's fence is rejected.
- **Out-of-order events?** Per-call provider sequence; older sequences never overwrite.
- **Isolation?** API key → workspace → `rana_app` role + RLS policies; see `tests/integration/rls.test.ts`.
