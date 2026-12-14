import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { schema } from "./schema/index.js";

/**
 * Single place where the PostgreSQL connection pool is created.
 *
 * postgres.js is used as the driver because it has first-class support for
 * transactions (`sql.begin`) and tagged-template parameter binding, which we
 * need for the idempotent, compare-and-set upserts in later phases.
 */

export type DatabaseSql = ReturnType<typeof postgres>;
export type Database = PostgresJsDatabase<typeof schema>;

export interface DbClientOptions {
  url: string;
  max: number;
  ssl: boolean;
  applicationName: string;
}

export interface DbClient {
  sql: DatabaseSql;
  db: Database;
  close: () => Promise<void>;
}

export function createDbClient(options: DbClientOptions): DbClient {
  const sql = postgres(options.url, {
    max: options.max,
    ssl: options.ssl ? "require" : false,
    idle_timeout: 20,
    connect_timeout: 10,
    max_lifetime: 60 * 30,
    onnotice: () => undefined,
    connection: { application_name: options.applicationName },
  });

  return {
    sql,
    db: drizzle(sql, { schema }),
    close: async () => {
      await sql.end({ timeout: 5 });
    },
  };
}

/** Cheap liveness probe for the readiness endpoint. */
export async function pingDatabase(sql: DatabaseSql): Promise<void> {
  await sql`select 1`;
}
