import { readFileSync } from "node:fs";
import type { UpstreamConfig } from "./config.js";

/** What the gateway records about a key it is skipping: when it may return, and why. */
export interface KeyState<Reason extends string = string> {
  until: number;
  reason: Reason;
  since: string;
}

/** The id a key's state is stored under: one state per upstream and key reference. */
export function keyStateId(upstream: string, keyRef: string): string {
  return `${upstream}|${keyRef}`;
}

/** Key state from the gateway's state file. A missing or unreadable file means no skips. */
export function readKeyStates<Reason extends string = string>(statePath: string): Record<string, KeyState<Reason>> {
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as { keys?: Record<string, KeyState<Reason>> };
    return parsed.keys && typeof parsed.keys === "object" ? parsed.keys : {};
  } catch {
    return {};
  }
}

/**
 * Keys to try, in order: usable keys in configured order, then skipped keys
 * soonest-to-return first, so a call is still attempted when every key is
 * marked and the first one has since been topped up or reset. `skippedUntil`
 * gives the deadline a key is skipped until (0 when it is usable).
 */
export function keyOrder(upstream: Pick<UpstreamConfig, "auth" | "keys">, skippedUntil: (keyRef: string) => number, now: number): string[] {
  if (upstream.auth === "none") return [""];
  const usable = upstream.keys.filter((keyRef) => skippedUntil(keyRef) <= now);
  const skipped = upstream.keys
    .filter((keyRef) => skippedUntil(keyRef) > now)
    .sort((a, b) => skippedUntil(a) - skippedUntil(b));
  return [...usable, ...skipped];
}
