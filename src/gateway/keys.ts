import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { UpstreamConfig } from "./config.js";

/** What the gateway records about a key it is skipping: when it may return, and why. */
export interface KeyState<Reason extends string = string> {
  until: number;
  reason: Reason;
  since: string;
}

/** Use a digest so a literal credential cannot be written into the state file. */
export function keyStateId(upstream: string, keyRef: string): string {
  return `${upstream}|${createHash("sha256").update(keyRef).digest("hex")}`;
}

/**
 * Read existing state, including the older upstream|keyRef format. Normalize
 * old entries in memory so a later write does not persist literal keys.
 */
export function readKeyStates<Reason extends string = string>(
  statePath: string,
  upstreams: Array<Pick<UpstreamConfig, "name" | "keys">> = []
): Record<string, KeyState<Reason>> {
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as { keys?: Record<string, KeyState<Reason>> };
    if (!parsed.keys || typeof parsed.keys !== "object") return {};
    const legacyIds = new Map<string, string>(
      upstreams.flatMap((upstream) =>
        upstream.keys.map((keyRef) => [`${upstream.name}|${keyRef}`, keyStateId(upstream.name, keyRef)] as const)
      )
    );
    const normalized: Record<string, KeyState<Reason>> = {};
    for (const [id, state] of Object.entries(parsed.keys)) {
      const separator = id.indexOf("|");
      if (separator < 1 || !state || typeof state.until !== "number") continue;
      const keyRef = id.slice(separator + 1);
      const canonicalId = legacyIds.get(id) ?? (/^[a-f0-9]{64}$/.test(keyRef)
        ? id
        : keyStateId(id.slice(0, separator), keyRef));
      if (!normalized[canonicalId] || normalized[canonicalId].until < state.until) {
        normalized[canonicalId] = state;
      }
    }
    return normalized;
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
