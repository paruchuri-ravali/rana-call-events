import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEV_SEED, seedDemoData } from "../../src/db/seed.js";
import {
  decodeEncryptionKey,
  decryptSecret,
  hashApiKey,
} from "../../src/helpers/crypto.js";
import {
  createTestClient,
  migrateTestDatabase,
  truncateAll,
} from "../helpers/test-db.js";

const apiKeyPepper = "seed-test-pepper-0123456789abcdef0123456789";
const secretEncryptionKey = Buffer.from(
  "seed-test-encryption-key-32-byte",
).toString("base64");

const client = createTestClient();
const sql = client.sql;

const options = {
  nodeEnv: "test",
  apiKeyPepper,
  secretEncryptionKey,
};

beforeAll(async () => {
  await migrateTestDatabase(client);
});

beforeEach(async () => {
  await truncateAll(sql);
});

afterAll(async () => {
  await client.close();
});

describe("development seed", () => {
  it("creates two fully configured tenants and is idempotent", async () => {
    const first = await seedDemoData(sql, options);
    expect(first).toEqual({
      workspaces: 2,
      apiKeys: 2,
      providerAccounts: 2,
      webhookEndpoints: 2,
    });

    const second = await seedDemoData(sql, options);
    expect(second).toEqual(first);
  });

  it("stores API keys only as digests", async () => {
    await seedDemoData(sql, options);

    const keys = await sql<
      { key_prefix: string; key_hash: string; plaintext?: string }[]
    >`SELECT key_prefix, key_hash FROM api_keys ORDER BY key_prefix`;

    expect(keys).toHaveLength(2);

    for (const key of keys) {
      expect(key.key_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(key.key_hash).not.toContain("rk_dev_");

      const seedKey = DEV_SEED.apiKeys.find(
        (candidate) => candidate.prefix === key.key_prefix,
      );
      expect(seedKey).toBeDefined();
      expect(key.key_hash).toBe(hashApiKey(seedKey!.plaintext, apiKeyPepper));
      expect(key.key_hash).not.toBe(seedKey!.plaintext);
    }
  });

  it("stores provider and endpoint secrets encrypted, never in plaintext", async () => {
    await seedDemoData(sql, options);
    const key = decodeEncryptionKey(secretEncryptionKey);

    const [account] = await sql<
      { signing_secret_encrypted: string; signing_secret_last4: string }[]
    >`
      SELECT signing_secret_encrypted, signing_secret_last4
      FROM provider_accounts WHERE external_account_id = 'acct_acme_demo'
    `;
    expect(account).toBeDefined();
    expect(account!.signing_secret_encrypted).not.toContain("whsec_dev_acme");
    expect(decryptSecret(account!.signing_secret_encrypted, key)).toBe(
      DEV_SEED.providerAccounts[0].signingSecret,
    );
    expect(account!.signing_secret_last4).toBe(
      DEV_SEED.providerAccounts[0].signingSecret.slice(-4),
    );

    const [endpoint] = await sql<
      { secret_encrypted: string; secret_last4: string }[]
    >`
      SELECT secret_encrypted, secret_last4
      FROM webhook_endpoints WHERE id = ${DEV_SEED.webhookEndpoints[0].id}
    `;
    expect(endpoint).toBeDefined();
    expect(endpoint!.secret_encrypted).not.toContain("whsec_dev_endpoint");
    expect(decryptSecret(endpoint!.secret_encrypted, key)).toBe(
      DEV_SEED.webhookEndpoints[0].secret,
    );
    expect(endpoint!.secret_last4).toBe(
      DEV_SEED.webhookEndpoints[0].secret.slice(-4),
    );
  });

  it("refuses to run in production", async () => {
    await expect(
      seedDemoData(sql, { ...options, nodeEnv: "production" }),
    ).rejects.toThrow(/production/);
  });
});
