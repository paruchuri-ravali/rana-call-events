import type { Logger } from "pino";

/**
 * Values that middleware attaches to the Hono context and every later handler
 * can read with full type safety (`c.get("logger")`).
 */
export interface AppVariables {
  requestId: string;
  logger: Logger;
}

export type AppEnv = { Variables: AppVariables };
