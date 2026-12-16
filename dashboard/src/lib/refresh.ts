import type { QueryClient } from "@tanstack/react-query";
import { isLive } from "@/lib/live-updates";

// The dashboard does not poll. Screens load their data when opened and the API
// pushes changes over the live stream (lib/live-updates.ts). After an action we
// reload right away. Only if the live stream is down do we add a few timed
// follow-ups while the background worker finishes, then stop.
const FOLLOW_UPS_MS = [1000, 2000, 3500, 5000, 8000, 12000];

let timers: ReturnType<typeof setTimeout>[] = [];

export function refreshSoon(qc: QueryClient): void {
  timers.forEach(clearTimeout);
  void qc.invalidateQueries();
  if (isLive()) return;
  timers = FOLLOW_UPS_MS.map((ms) => setTimeout(() => void qc.invalidateQueries(), ms));
}
