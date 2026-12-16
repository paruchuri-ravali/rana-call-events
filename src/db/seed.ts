import type { DatabaseSql } from "./client.js";
import {
  decodeEncryptionKey,
  encryptSecret,
  hashApiKey,
  secretLast4,
} from "../helpers/crypto.js";

/**
 * Development seed data.
 *
 * These credentials are intentionally public, fixed and obvious. They exist
 * only so the demo works out of the box and so integration tests have stable
 * ids. The seed refuses to run when NODE_ENV=production, and every secret is
 * still stored encrypted/hashed exactly like real data.
 *
 * Fixed UUIDs make demos reproducible: `GET /v1/calls` etc. can reference a
 * stable workspace without a lookup step.
 */

export const DEV_SEED = {
  workspaces: [
    {
      id: "00000000-0000-4000-8000-000000000001",
      name: "Acme Telecom",
      slug: "acme",
    },
    {
      id: "00000000-0000-4000-8000-000000000002",
      name: "Globex Voice",
      slug: "globex",
    },
  ],
  apiKeys: [
    {
      id: "00000000-0000-4000-8000-000000000011",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      name: "Acme demo key",
      prefix: "rk_dev_acme01",
      plaintext:
        "rk_dev_acme01_3f8c1d9a4b7e6c5d9f0a1b2c3d4e5f60718293a4b5c6d7e8f9012345678abcd",
    },
    {
      id: "00000000-0000-4000-8000-000000000012",
      workspaceId: "00000000-0000-4000-8000-000000000002",
      name: "Globex demo key",
      prefix: "rk_dev_globex02",
      plaintext:
        "rk_dev_globex02_9a8b7c6d5e4f30211203f4e5d6c7b8a9908172635445362718091a2b3c4d5e6f",
    },
  ],
  providerAccounts: [
    {
      id: "00000000-0000-4000-8000-000000000021",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      provider: "demo",
      externalAccountId: "acct_acme_demo",
      signingSecret: "whsec_dev_acme_0123456789abcdef0123456789abcdef",
    },
    {
      id: "00000000-0000-4000-8000-000000000022",
      workspaceId: "00000000-0000-4000-8000-000000000002",
      provider: "demo",
      externalAccountId: "acct_globex_demo",
      signingSecret: "whsec_dev_globex_fedcba9876543210fedcba9876543210",
    },
  ],
  webhookEndpoints: [
    {
      id: "00000000-0000-4000-8000-000000000031",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      url: "http://localhost:3000/demo/receiver/acme",
      description: "Acme local demo receiver",
      secret: "whsec_dev_endpoint_acme_0123456789abcdef",
    },
    {
      id: "00000000-0000-4000-8000-000000000032",
      workspaceId: "00000000-0000-4000-8000-000000000002",
      url: "http://localhost:3000/demo/receiver/globex",
      description: "Globex local demo receiver",
      secret: "whsec_dev_endpoint_globex_fedcba9876543210",
    },
  ],
} as const;

export interface SeedOptions {
  nodeEnv: string;
  apiKeyPepper: string;
  secretEncryptionKey: string;
}

export interface SeedSummary {
  workspaces: number;
  apiKeys: number;
  providerAccounts: number;
  webhookEndpoints: number;
}

export async function seedDemoData(
  sql: DatabaseSql,
  options: SeedOptions,
): Promise<SeedSummary> {
  if (options.nodeEnv === "production") {
    throw new Error("Refusing to seed demo data in production");
  }

  const encryptionKey = decodeEncryptionKey(options.secretEncryptionKey);

  await sql.begin(async (tx) => {
    for (const workspace of DEV_SEED.workspaces) {
      await tx`
        INSERT INTO workspaces (id, name, slug)
        VALUES (${workspace.id}, ${workspace.name}, ${workspace.slug})
        ON CONFLICT DO NOTHING
      `;
    }

    for (const key of DEV_SEED.apiKeys) {
      await tx`
        INSERT INTO api_keys (id, workspace_id, name, key_prefix, key_hash, hash_version)
        VALUES (
          ${key.id},
          ${key.workspaceId},
          ${key.name},
          ${key.prefix},
          ${hashApiKey(key.plaintext, options.apiKeyPepper)},
          1
        )
        ON CONFLICT DO NOTHING
      `;
    }

    for (const account of DEV_SEED.providerAccounts) {
      await tx`
        INSERT INTO provider_accounts (
          id, workspace_id, provider, external_account_id,
          signing_secret_encrypted, signing_secret_key_version, signing_secret_last4
        )
        VALUES (
          ${account.id},
          ${account.workspaceId},
          ${account.provider},
          ${account.externalAccountId},
          ${encryptSecret(account.signingSecret, encryptionKey)},
          1,
          ${secretLast4(account.signingSecret)}
        )
        ON CONFLICT DO NOTHING
      `;
    }

    for (const endpoint of DEV_SEED.webhookEndpoints) {
      await tx`
        INSERT INTO webhook_endpoints (
          id, workspace_id, url, secret_encrypted, secret_key_version,
          secret_last4, description, enabled
        )
        VALUES (
          ${endpoint.id},
          ${endpoint.workspaceId},
          ${endpoint.url},
          ${encryptSecret(endpoint.secret, encryptionKey)},
          1,
          ${secretLast4(endpoint.secret)},
          ${endpoint.description},
          true
        )
        ON CONFLICT DO NOTHING
      `;
    }
  });

  const [counts] = await sql<
    {
      workspaces: string;
      api_keys: string;
      provider_accounts: string;
      webhook_endpoints: string;
    }[]
  >`
    SELECT
      (SELECT count(*) FROM workspaces) AS workspaces,
      (SELECT count(*) FROM api_keys) AS api_keys,
      (SELECT count(*) FROM provider_accounts) AS provider_accounts,
      (SELECT count(*) FROM webhook_endpoints) AS webhook_endpoints
  `;

  return {
    workspaces: Number(counts?.workspaces ?? 0),
    apiKeys: Number(counts?.api_keys ?? 0),
    providerAccounts: Number(counts?.provider_accounts ?? 0),
    webhookEndpoints: Number(counts?.webhook_endpoints ?? 0),
  };
}
