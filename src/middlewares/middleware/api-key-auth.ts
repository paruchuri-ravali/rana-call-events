import type { MiddlewareHandler } from "hono";

import type { DatabaseSql } from "../../db/client.js";
import { Errors, toLogError } from "../../helpers/errors.js";
import { hashApiKey, hexDigestsEqual } from "../../helpers/crypto.js";
import type { AppEnv } from "../../types.ts";
import type { ScopedSql } from "../../db/workspace-scope.js";

/**
 * API-key authentication for internal endpoints (claim/process/retry/DLQ).
 *
 * The workspace is resolved exclusively from the authenticated API key —
 * never from a request-body or query value, which a caller could forge to
 * reach another tenant's data. Missing, malformed, unknown, mismatched and
 * revoked keys all produce the same generic 401.
 */

export interface ApiKeyAuthOptions {
  sql: DatabaseSql;
  pepper: string;
}

const PREFIX_PATTERN = /^(rk_(?:live|dev)_[A-Za-z0-9]+)_/;

function extractToken(c: {
  req: { header: (name: string) => string | undefined };
}): string | null {
  const authorization = c.req.header("authorization");
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    return match?.[1]?.trim() ?? null;
  }
  const apiKeyHeader = c.req.header("x-api-key");
  return apiKeyHeader?.trim() ? apiKeyHeader.trim() : null;
}

export function createApiKeyAuth(
  options: ApiKeyAuthOptions,
): MiddlewareHandler<AppEnv> {
  const { sql, pepper } = options;

  return async (c, next) => {
    const token = extractToken(c);
    const prefix = token ? PREFIX_PATTERN.exec(token)?.[1] : undefined;
    if (!token || !prefix) {
      throw Errors.unauthorized("Invalid API key");
    }

    let row:
      | {
          id: string;
          workspace_id: string;
          key_hash: string;
          revoked_at: string | Date | null;
        }
      | undefined;

    try {
      const [found] = await sql<
        {
          id: string;
          workspace_id: string;
          key_hash: string;
          revoked_at: string | Date | null;
        }[]
      >`
        SELECT id, workspace_id, key_hash, revoked_at
        FROM api_keys
        WHERE key_prefix = ${prefix}
      `;
      row = found;
    } catch (error) {
      c.get("logger").error(
        { err: toLogError(error) },
        "api_key_lookup_failed",
      );
      throw Errors.serviceUnavailable();
    }

    if (
      !row ||
      row.revoked_at !== null ||
      !hexDigestsEqual(row.key_hash, hashApiKey(token, pepper))
    ) {
      throw Errors.unauthorized("Invalid API key");
    }

    c.set("workspaceId", row.workspace_id);
    c.set("apiKeyId", row.id);

    try {
      await sql`
        UPDATE api_keys
        SET last_used_at = now(), updated_at = now()
        WHERE id = ${row.id}
      `;
    } catch (error) {
      // Bookkeeping must not fail an otherwise authenticated request.
      c.get("logger").warn(
        { err: toLogError(error) },
        "api_key_last_used_update_failed",
      );
    }

    // Everything downstream runs as the tenant role with RLS enforced.
    const run = (sql as Partial<ScopedSql>).inWorkspace;
    if (run) {
      await run(row.workspace_id, async () => {
        await next();
      });
    } else {
      await next();
    }
  };
}
