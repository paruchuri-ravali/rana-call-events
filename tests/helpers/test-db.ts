import { migrate } from "drizzle-orm/postgres-js/migrator";
import { expect } from "vitest";
import {
  createDbClient,
  type DbClient,
  type DatabaseSql,
} from "../../src/db/client.js";
import {
  decodeEncryptionKey,
  encryptSecret,
  hashApiKey,
  secretLast4,
} from "../../src/helpers/crypto.js";

/**
 * Integration tests run against a real PostgreSQL database (docker compose
 * creates `rana_call_events_test`). Every test file gets its own pool and
 * truncates the data it owns; migrations are idempotent.
 */

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  "postgres://rana:rana_dev_password@localhost:5433/rana_call_events_test";

export function createTestClient(max = 6): DbClient {
  return createDbClient({
    url: TEST_DATABASE_URL,
    max,
    ssl: false,
    applicationName: "rana-call-events-test",
  });
}

export async function migrateTestDatabase(client: DbClient): Promise<void> {
  await migrate(client.db, { migrationsFolder: "drizzle" });
}

export async function truncateAll(sql: DatabaseSql): Promise<void> {
  await sql`
    TRUNCATE TABLE
      usage_corrections,
      usage_records,
      webhook_deliveries,
      calls,
      provider_events,
      webhook_endpoints,
      provider_accounts,
      api_keys,
      workspaces
    RESTART IDENTITY CASCADE
  `;
}

export const TEST_WORKSPACES = {
  a: "11111111-1111-4111-8111-111111111111",
  b: "22222222-2222-4222-8222-222222222222",
} as const;

export const TEST_ACCOUNTS = {
  a: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  b: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
} as const;

/** Same development key used throughout the test suite. */
export const TEST_SECRET_ENCRYPTION_KEY =
  "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";

export function encryptTestSecret(secret: string): string {
  return encryptSecret(secret, decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY));
}

export async function insertWorkspace(
  sql: DatabaseSql,
  id: string,
  slug: string,
  name = `Workspace ${slug}`,
): Promise<void> {
  await sql`INSERT INTO workspaces (id, name, slug) VALUES (${id}, ${name}, ${slug})`;
}

export interface InsertProviderAccountOptions {
  id: string;
  workspaceId: string;
  externalAccountId: string;
  provider?: string;
  /** Plaintext secret, encrypted with the test key before insertion. */
  signingSecret?: string;
  /** Pre-encrypted envelope, for decryption-failure tests. */
  signingSecretEncrypted?: string;
  previousSigningSecret?: string;
  previousSigningSecretEncrypted?: string;
  previousSecretExpiresAt?: Date | null;
  enabled?: boolean;
}

export async function insertProviderAccount(
  sql: DatabaseSql,
  options: InsertProviderAccountOptions,
): Promise<void> {
  const signingSecretEncrypted =
    options.signingSecret !== undefined
      ? encryptTestSecret(options.signingSecret)
      : (options.signingSecretEncrypted ?? "v1.test.test.test");

  const previousSigningSecretEncrypted =
    options.previousSigningSecret !== undefined
      ? encryptTestSecret(options.previousSigningSecret)
      : (options.previousSigningSecretEncrypted ?? null);

  const last4 =
    options.signingSecret !== undefined
      ? secretLast4(options.signingSecret)
      : "test";

  const previousSecretExpiresAt = options.previousSecretExpiresAt
    ? options.previousSecretExpiresAt.toISOString()
    : null;

  await sql`
    INSERT INTO provider_accounts (
      id, workspace_id, provider, external_account_id,
      signing_secret_encrypted, signing_secret_last4,
      previous_signing_secret_encrypted, previous_secret_expires_at, enabled
    )
    VALUES (
      ${options.id},
      ${options.workspaceId},
      ${options.provider ?? "demo"},
      ${options.externalAccountId},
      ${signingSecretEncrypted},
      ${last4},
      ${previousSigningSecretEncrypted},
      ${previousSecretExpiresAt}::timestamptz,
      ${options.enabled ?? true}
    )
  `;
}

export async function insertProviderEvent(
  sql: DatabaseSql,
  options: {
    id: string;
    workspaceId: string;
    providerAccountId: string;
    providerEventId: string;
  },
): Promise<void> {
  await sql`
    INSERT INTO provider_events (
      id, workspace_id, provider_account_id, provider_event_id, event_type,
      occurred_at, payload, signature_timestamp
    )
    VALUES (
      ${options.id},
      ${options.workspaceId},
      ${options.providerAccountId},
      ${options.providerEventId},
      'call.completed',
      now(),
      ${JSON.stringify({ call_id: "test" })}::jsonb,
      now()
    )
  `;
}

export async function insertCall(
  sql: DatabaseSql,
  options: {
    id: string;
    workspaceId: string;
    providerAccountId: string;
    providerCallId: string;
    status?: string;
    lastEventId?: string | null;
    providerSequence?: bigint;
    durationSeconds?: number | null;
  },
): Promise<void> {
  await sql`
    INSERT INTO calls (
      id, workspace_id, provider_account_id, provider_call_id,
      direction, status, from_number, to_number,
      duration_seconds, provider_sequence, last_event_id
    )
    VALUES (
      ${options.id},
      ${options.workspaceId},
      ${options.providerAccountId},
      ${options.providerCallId},
      'inbound',
      ${options.status ?? "completed"},
      '+15550000001',
      '+15550000002',
      ${options.durationSeconds ?? 120},
      ${options.providerSequence ?? 10n},
      ${options.lastEventId ?? null}
    )
  `;
}

export async function insertUsageRecord(
  sql: DatabaseSql,
  options: {
    id: string;
    workspaceId: string;
    callId: string;
    baseDuration: number;
    lastSequence: bigint;
  },
): Promise<void> {
  await sql`
    INSERT INTO usage_records (
      id, workspace_id, call_id, period,
      base_duration_seconds, duration_seconds, billable_units, last_source_sequence
    )
    VALUES (
      ${options.id},
      ${options.workspaceId},
      ${options.callId},
      '2026-12-01',
      ${options.baseDuration},
      ${options.baseDuration},
      ${Math.ceil(options.baseDuration / 60)},
      ${options.lastSequence}
    )
  `;
}

export interface InsertApiKeyOptions {
  id: string;
  workspaceId: string;
  /** Full plaintext key, e.g. `rk_dev_testkey1_<secret>`. Only its hash is stored. */
  plaintext: string;
  pepper: string;
  revokedAt?: Date | null;
}

export async function insertApiKey(
  sql: DatabaseSql,
  options: InsertApiKeyOptions,
): Promise<void> {
  const prefix = /^(rk_(?:live|dev)_[A-Za-z0-9]+)_/.exec(
    options.plaintext,
  )?.[1];
  if (!prefix) throw new Error(`Bad test API key format: ${options.plaintext}`);

  await sql`
    INSERT INTO api_keys (id, workspace_id, name, key_prefix, key_hash, hash_version, revoked_at)
    VALUES (
      ${options.id},
      ${options.workspaceId},
      'test key',
      ${prefix},
      ${hashApiKey(options.plaintext, options.pepper)},
      1,
      ${options.revokedAt ? options.revokedAt.toISOString() : null}::timestamptz
    )
  `;
}

/** Creates workspace + provider account and returns their ids. */
export async function seedTenant(
  sql: DatabaseSql,
  workspaceId: string,
  accountId: string,
  slug: string,
  options: { signingSecret?: string; externalAccountId?: string } = {},
): Promise<void> {
  await insertWorkspace(sql, workspaceId, slug);
  await insertProviderAccount(sql, {
    id: accountId,
    workspaceId,
    externalAccountId: options.externalAccountId ?? `acct_${slug}`,
    signingSecret: options.signingSecret,
  });
}

/** Asserts that a promise rejects with a PostgreSQL constraint violation. */
export async function expectConstraintViolation(
  operation: Promise<unknown>,
  code: "23503" | "23505" | "23514" | "23502",
): Promise<void> {
  await expect(operation).rejects.toMatchObject({ code });
}
