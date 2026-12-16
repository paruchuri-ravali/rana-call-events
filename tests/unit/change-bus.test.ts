import { describe, expect, it } from "vitest";
import { publishChange, subscribeChanges } from "../../src/services/change-bus.js";

describe("change bus", () => {
  it("delivers a signal to subscribers of the same workspace", () => {
    const seen: string[] = [];
    const off = subscribeChanges("ws-a", (s) => seen.push(s.kind));
    publishChange("ws-a", "event_ingested");
    off();
    expect(seen).toEqual(["event_ingested"]);
  });

  it("never delivers one workspace's signal to another workspace", () => {
    const seenByB: string[] = [];
    const off = subscribeChanges("ws-b", (s) => seenByB.push(s.kind));
    publishChange("ws-a", "event_ingested");
    off();
    expect(seenByB).toEqual([]);
  });

  it("stops delivering after unsubscribe", () => {
    const seen: string[] = [];
    const off = subscribeChanges("ws-c", (s) => seen.push(s.kind));
    off();
    publishChange("ws-c", "api_write");
    expect(seen).toEqual([]);
  });
});
