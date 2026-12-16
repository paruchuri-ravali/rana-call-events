import { EventEmitter } from "node:events";

/**
 * In-process change signals, one channel per workspace.
 *
 * It carries no data, only "something changed", so a dashboard connected to
 * GET /v1/stream knows to reload what it is showing. Publishers: provider
 * webhook ingestion, the event worker, and any successful authenticated write.
 *
 * Scope: one process. A worker running as a separate process publishes into its
 * own (empty) bus, so dashboards then update on the next write or manual
 * refresh. Cross-process push would need Postgres LISTEN/NOTIFY or Redis.
 */
export interface ChangeSignal {
  kind: string;
  at: number;
}

const bus = new EventEmitter();
bus.setMaxListeners(0);

export function publishChange(workspaceId: string, kind: string): void {
  bus.emit(workspaceId, { kind, at: Date.now() } satisfies ChangeSignal);
}

export function subscribeChanges(
  workspaceId: string,
  listener: (signal: ChangeSignal) => void,
): () => void {
  bus.on(workspaceId, listener);
  return () => {
    bus.off(workspaceId, listener);
  };
}
