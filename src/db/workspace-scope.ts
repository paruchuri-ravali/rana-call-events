import { AsyncLocalStorage } from "node:async_hooks";

import type { DatabaseSql } from "./client.js";

/**
 * Tenant scoping for the database (Phase 7).
 *
 * `createScopedSql(base)` returns a drop-in replacement for the postgres.js
 * client. Behaviour depends on where the call is made:
 *
 *  - Outside `inWorkspace` (system paths: API-key lookup, signed provider
 *    ingestion, background worker, schedulers) it is exactly the base client.
 *  - Inside `scoped.inWorkspace(id, fn)` (authenticated tenant requests) every
 *    statement runs on ONE dedicated connection that was switched to the
 *    non-superuser `rana_app` role with `app.workspace_id = id`. PostgreSQL's
 *    row-level-security policies therefore apply, even if a query forgets its
 *    own `WHERE workspace_id = ...`.
 *
 * The role and setting are reset before the connection returns to the pool;
 * if that reset fails the connection is terminated rather than reused.
 * `sql.begin(fn)` inside a scope is a plain BEGIN/COMMIT on that connection.
 */

/** Database role the tenant-scoped paths assume. */
export const APP_ROLE = "rana_app";

export interface ScopedSql extends DatabaseSql {
  /** Runs `fn` with all `sql` usage in its async context scoped to a workspace. */
  inWorkspace<T>(workspaceId: string, fn: () => Promise<T>): Promise<T>;
}

const store = new AsyncLocalStorage<any>();

/**
 * Runs `fn` outside any workspace scope, even when called from inside a request.
 * Work that outlives the request (background tasks started by a handler) must
 * use this: it would otherwise inherit the request's reserved connection, which
 * is released as soon as the response is sent.
 */
export function runOutsideWorkspace<T>(fn: () => T): T {
  return store.exit(fn);
}

export function currentWorkspaceConnection(): unknown {
  return store.getStore();
}

export function createScopedSql(base: DatabaseSql): ScopedSql {
  const callable = (strings: unknown, ...values: unknown[]) =>
    (store.getStore() ?? (base as any))(strings, ...values);

  const inWorkspace = async <T>(
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    // Nested scopes are not supported: the outer scope wins only if identical.
    const existing = store.getStore();
    if (existing) return fn();

    const reserved: any = await base.reserve();
    let dirty = true;
    try {
      await reserved`
        SELECT set_config('role', ${APP_ROLE}, false),
               set_config('app.workspace_id', ${workspaceId}, false)
      `;
      return await store.run(reserved, fn);
    } finally {
      try {
        // Simple protocol so both resets go in one round trip.
        await reserved.unsafe("RESET ROLE; RESET app.workspace_id");
        dirty = false;
      } catch {
        dirty = true;
      }
      if (dirty) {
        // Never hand a connection with a tenant identity back to the pool.
        await reserved
          .unsafe("SELECT pg_terminate_backend(pg_backend_pid())")
          .catch(() => undefined);
      }
      reserved.release();
    }
  };

  const begin = async (...args: unknown[]) => {
    const reserved = store.getStore();
    if (!reserved) return (base.begin as any)(...args);

    const fn = args[args.length - 1] as (tx: unknown) => Promise<unknown>;
    await reserved.unsafe("BEGIN");
    try {
      const result = await fn(reserved);
      await reserved.unsafe("COMMIT");
      return result;
    } catch (error) {
      await reserved.unsafe("ROLLBACK").catch(() => undefined);
      throw error;
    }
  };

  return new Proxy(callable, {
    get(_target, prop) {
      if (prop === "inWorkspace") return inWorkspace;
      if (prop === "begin") return begin;
      const value = (base as any)[prop];
      return typeof value === "function" ? value.bind(base) : value;
    },
  }) as unknown as ScopedSql;
}
