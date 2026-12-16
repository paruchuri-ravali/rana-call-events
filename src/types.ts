import type { Logger } from "./helpers/logger.js";

/**
 * Values that middleware attaches to the Hono context and every later handler
 * can read with full type safety (`c.get("logger")`).
 */
export interface AppVariables {
  requestId: string;
  logger: Logger;
  /** Set by the API-key auth middleware on internal routes. */
  workspaceId?: string;
  apiKeyId?: string;
}

export type AppEnv = { Variables: AppVariables };
