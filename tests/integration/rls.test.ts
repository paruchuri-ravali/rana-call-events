import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createScopedSql } from "../../src/db/workspace-scope.js";
import { createApiKeyAuth } from "../../src/middlewares/middleware/api-key-auth.js";
import {
  TEST_ACCOUNTS,
  TEST_WORKSPACES,
  createTestClient,
  insertApiKey,
  insertCall,
  migrateTestDatabase,
  seedTenant,
  truncateAll,
} from "../helpers/test-db.js";

const client = createTestClient();
const scoped = createScopedSql(client.sql);
const runInWorkspace = <T>(id: string, fn: () => Promise<T>) =>
  scoped.inWorkspace(id, fn);
const A = TEST_WORKSPACES.a;
const B = TEST_WORKSPACES.b;

beforeAll(async () => {
  await migrateTestDatabase(client);
});
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  await truncateAll(client.sql);
  await seedTenant(client.sql, A, TEST_ACCOUNTS.a, "tenant-a");
  await seedTenant(client.sql, B, TEST_ACCOUNTS.b, "tenant-b");
  await insertCall(client.sql, {
    id: "c1111111-1111-4111-8111-111111111111",
    workspaceId: A,
    providerAccountId: TEST_ACCOUNTS.a,
    providerCallId: "call_a",
  });
  await insertCall(client.sql, {
    id: "c2222222-2222-4222-8222-222222222222",
    workspaceId: B,
    providerAccountId: TEST_ACCOUNTS.b,
    providerCallId: "call_b",
  });
});

describe("row-level security", () => {
  it("rana_app is a non-superuser role without BYPASSRLS", async () => {
    const [r] = await client.sql<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'rana_app'`;
    expect(r).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("unscoped (system) access sees every tenant", async () => {
    const rows = await scoped`SELECT provider_call_id FROM calls`;
    expect(rows).toHaveLength(2);
  });

  it("a scoped workspace only sees its own rows", async () => {
    const rows = await runInWorkspace(A, () =>
      scoped<{ provider_call_id: string }[]>`SELECT provider_call_id FROM calls`,
    );
    expect(rows.map((r) => r.provider_call_id)).toEqual(["call_a"]);
  });

  it("an explicit cross-tenant WHERE still returns nothing", async () => {
    const rows = await runInWorkspace(A, () =>
      scoped`SELECT 1 FROM calls WHERE workspace_id = ${B}`,
    );
    expect(rows).toHaveLength(0);
  });

  it("cannot update another tenant's rows", async () => {
    const res = await runInWorkspace(A, () =>
      scoped`UPDATE calls SET status = 'failed' WHERE workspace_id = ${B}`,
    );
    expect(res.count).toBe(0);
    const [row] = await client.sql`SELECT status FROM calls WHERE provider_call_id = 'call_b'`;
    expect(row?.status).toBe("completed");
  });

  it("cannot insert a row for another tenant", async () => {
    await expect(
      runInWorkspace(A, () =>
        insertCall(scoped, {
          id: "c3333333-3333-4333-8333-333333333333",
          workspaceId: B,
          providerAccountId: TEST_ACCOUNTS.b,
          providerCallId: "forged",
        }),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("fails closed when the workspace setting is empty", async () => {
    const rows = await client.sql.begin(async (tx) => {
      await tx`SELECT set_config('role', 'rana_app', true)`;
      return tx`SELECT 1 FROM calls`;
    });
    expect(rows).toHaveLength(0);
  });

  it("scoped sql.begin applies the scope to the whole transaction", async () => {
    const counts = await runInWorkspace(B, () =>
      scoped.begin(async (tx) => {
        const calls = await tx`SELECT 1 FROM calls`;
        const accounts = await tx`SELECT 1 FROM provider_accounts`;
        return [calls.length, accounts.length];
      }),
    );
    expect(counts).toEqual([1, 1]);
  });

  it("scope does not leak onto the pooled connection afterwards", async () => {
    await runInWorkspace(A, () => scoped`SELECT 1 FROM calls`);
    const rows = await scoped`SELECT 1 FROM calls`;
    expect(rows).toHaveLength(2);
  });

  it("the tenant role cannot delete or touch api key writes", async () => {
    await expect(
      runInWorkspace(A, () => scoped`DELETE FROM calls`),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      runInWorkspace(A, () => scoped`UPDATE api_keys SET name = 'x'`),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("API-key auth runs the rest of the request as the tenant role", async () => {
    const pepper = "test-pepper-0123456789abcdef0123456789abcdef";
    const key = "rk_dev_rlskeya_0123456789abcdef0123456789abcdef01";
    await insertApiKey(client.sql, {
      id: "d1111111-1111-4111-8111-111111111111",
      workspaceId: A,
      plaintext: key,
      pepper,
    });
    const app = new Hono<any>();
    app.use("*", async (c, next) => {
      c.set("logger", { error() {}, warn() {} });
      await next();
    });
    app.use("*", createApiKeyAuth({ sql: scoped, pepper }));
    app.get("/who", async (c) => {
      const [who] = await scoped`SELECT current_user AS u`;
      const calls = await scoped`SELECT provider_call_id FROM calls`;
      return c.json({ user: who?.u, calls: calls.map((r) => r.provider_call_id) });
    });

    const res = await app.request("/who", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(await res.json()).toEqual({ user: "rana_app", calls: ["call_a"] });

    // The pooled connection is back to the system role afterwards.
    const [after] = await scoped`SELECT current_user AS u`;
    expect(after?.u).not.toBe("rana_app");
  });
});
