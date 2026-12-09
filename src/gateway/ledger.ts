import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What one upstream call cost, in whichever unit the vendor reported. */
export interface CallCost {
  usd?: number;
  credits?: number;
}

/** One line of the gateway ledger: a single attempt against one upstream key. */
export interface LedgerEntry {
  ts: string;
  session: string;
  /** Name and version the connecting agent announced, when it did. */
  client?: string;
  upstream: string;
  tool: string;
  /** Key reference (`doppler:NAME`, `env:NAME`), never the key itself. */
  key: string;
  attempt: number;
  ok: boolean;
  duration_ms: number;
  /** `quota` means the key was out of credit and the gateway moved on. */
  error_class?: "quota" | "auth" | "upstream" | "gateway";
  error?: string;
  args?: string;
  result_bytes?: number;
  cost?: CallCost;
  /** File holding this attempt's full request and response, relative to the payload directory. */
  payload?: string;
}

const ARGS_LIMIT = 2000;
const ERROR_LIMIT = 300;

/** Replace resolved secrets, including JSON- and URL-encoded forms. */
export function redact(text: string, secrets: Iterable<string>): string {
  // Match longest first and replace in one pass so overlapping secrets and
  // the replacement text itself cannot interfere. Short secrets may cause
  // over-redaction, but must not be written to disk or returned to a client.
  const values = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    values.add(secret);
    values.add(JSON.stringify(secret).slice(1, -1));
    values.add(new URLSearchParams([["v", secret]]).toString().slice(2));
    // URI encoders reject lone surrogate code points; retain the raw and
    // JSON forms even if an unusual secret contains one.
    try {
      values.add(encodeURIComponent(secret));
      values.add(encodeURI(secret));
    } catch { /* raw and JSON forms still need redaction */ }
  }
  if (values.size === 0) return text;
  const pattern = new RegExp([...values].sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return text.replace(pattern, "[redacted]");
}

/** Redact strings and object keys before serialization can escape them. */
export function redactDeep<T>(value: T, secrets: Iterable<string>): T {
  if (typeof value === "string") return redact(value, secrets) as T;
  if (Array.isArray(value)) {
    const items = value.map((item) => redactDeep(item, secrets));
    return items.some((item, index) => item !== value[index]) ? items as T : value;
  }
  if (value && typeof value === "object") {
    const original = Object.entries(value);
    const entries = original.map(([key, item]) => [redact(key, secrets), redactDeep(item, secrets)] as const);
    return entries.some(([key, item], index) => key !== original[index][0] || item !== original[index][1])
      ? Object.fromEntries(entries) as T : value;
  }
  return value;
}

function numberAt(text: string, pattern: RegExp): number | undefined {
  const match = text.match(pattern);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Where vendors report credits spent, as paths into the returned JSON, in the
 * order they are tried. `creditsUsed` anywhere in the body is tried before
 * all of these.
 */
const CREDIT_PATHS: string[][] = [
  // Firecrawl: an Alexandria execution's total, and a provider-routed scrape.
  // Read at these paths only, because a catalogue lookup lists a `creditsCost`
  // price for every capability and none of those is a charge.
  ["data", "creditsCost"],
  ["data", "metadata", "provider", "creditsCost"],
  // Context.dev, on every response.
  ["key_metadata", "credits_consumed"],
  // Tavily, when the call passed `include_usage: true`.
  ["usage", "credits"],
  // Serper, at the top level of the response only.
  ["credits"],
];

function numberAtPath(body: unknown, path: string[]): number | undefined {
  let node = body;
  for (const key of path) {
    if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return typeof node === "number" && Number.isFinite(node) ? node : undefined;
}

/**
 * Pull the vendor-reported cost out of a tool result. Dollars and credits
 * are kept apart and never converted.
 *
 * - `usd`: Parallel's `_meta["parallel/usage"].cost_usd`, Exa's `costDollars.total`.
 * - `credits`: Firecrawl's `creditsUsed`, or failing that the first of
 *   `CREDIT_PATHS` that holds a number in a JSON body (Firecrawl
 *   `creditsCost`, Context.dev, Tavily, Serper).
 *
 * Returns undefined when the result carries none of these.
 */
export function extractCost(result: unknown): CallCost | undefined {
  if (!result || typeof result !== "object") return undefined;
  const record = result as Record<string, unknown>;
  const cost: CallCost = {};

  const meta = record._meta;
  if (meta && typeof meta === "object") {
    for (const [key, value] of Object.entries(meta as Record<string, unknown>)) {
      if (!key.toLowerCase().includes("usage") || !value || typeof value !== "object") continue;
      const usd = (value as Record<string, unknown>).cost_usd;
      if (typeof usd === "number" && Number.isFinite(usd)) cost.usd = usd;
    }
  }

  const parts: string[] = [];
  const bodies: unknown[] = [];
  if (record.structuredContent !== undefined) {
    parts.push(JSON.stringify(record.structuredContent));
    bodies.push(record.structuredContent);
  }
  if (Array.isArray(record.content)) {
    for (const item of record.content) {
      if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
        parts.push((item as { text: string }).text);
      }
    }
  }
  const text = parts.join("\n");
  if (text) {
    const usd = numberAt(text, /"costDollars"\s*:\s*\{[^{}]*?"total"\s*:\s*([0-9.]+)/);
    const credits = numberAt(text, /"creditsUsed"\s*:\s*([0-9.]+)/);
    if (cost.usd === undefined && usd !== undefined) cost.usd = usd;
    if (credits !== undefined) cost.credits = credits;
  }

  if (cost.credits === undefined) {
    for (const part of parts.slice(bodies.length)) {
      if (!part.trimStart().startsWith("{")) continue;
      try {
        bodies.push(JSON.parse(part));
      } catch {
        // Not a JSON body; nothing to read a path from.
      }
    }
    search: for (const path of CREDIT_PATHS) {
      for (const body of bodies) {
        const credits = numberAtPath(body, path);
        if (credits === undefined) continue;
        cost.credits = credits;
        break search;
      }
    }
  }

  return cost.usd === undefined && cost.credits === undefined ? undefined : cost;
}

export interface LedgerSummaryRow {
  upstream: string;
  key: string;
  calls: number;
  errors: number;
  quota_errors: number;
  usd: number;
  credits: number;
  last_call: string;
}

/**
 * Append-only JSONL record of every call the gateway forwards. The file is
 * created 0600 because arguments can hold queries the operator considers
 * private.
 */
export class Ledger {
  constructor(
    private readonly path: string,
    private readonly logArguments: boolean,
    private readonly payloadDir?: string
  ) {}

  /**
   * Save one attempt's complete request and response as its own file
   * (`<day>/<time>-<id>.json`, mode 0600) and return its relative path. The
   * ledger line stays small enough to scan; the body is here when needed.
   * Returns undefined when payload logging is off or the write fails.
   */
  writePayload(
    entry: Pick<LedgerEntry, "ts" | "session" | "upstream" | "tool" | "key" | "attempt">,
    request: unknown,
    response: unknown,
    secrets: Iterable<string>
  ): string | undefined {
    if (!this.payloadDir) return undefined;
    try {
      const day = entry.ts.slice(0, 10);
      const id = `${entry.ts.slice(11, 23).replace(/[:.]/g, "")}-${entry.upstream}-${Math.random().toString(36).slice(2, 8)}`;
      const relative = join(day, `${id}.json`);
      mkdirSync(join(this.payloadDir, day), { recursive: true, mode: 0o700 });
      const body = JSON.stringify(redactDeep({ ...entry, request, response }, [...secrets]), null, 2);
      writeFileSync(join(this.payloadDir, relative), body, { mode: 0o600 });
      return relative;
    } catch (error) {
      process.stderr.write(`coldsearch gateway: payload write failed (${(error as Error).message})\n`);
      return undefined;
    }
  }

  getPath(): string {
    return this.path;
  }

  /** Serialize call arguments for the ledger, or undefined when disabled. */
  formatArgs(args: unknown, secrets: Iterable<string>): string | undefined {
    if (!this.logArguments || args === undefined) return undefined;
    let text: string;
    try {
      text = JSON.stringify(redactDeep(args, [...secrets]));
    } catch {
      text = "[unserializable arguments]";
    }
    return text.length > ARGS_LIMIT ? `${text.slice(0, ARGS_LIMIT)}…` : text;
  }

  formatError(error: string, secrets: Iterable<string>): string {
    const text = redact(error, secrets);
    return text.length > ERROR_LIMIT ? `${text.slice(0, ERROR_LIMIT)}…` : text;
  }

  /**
   * Write one entry. A ledger that cannot be written is reported on stderr
   * once per failure and never fails the tool call it describes.
   */
  append(entry: LedgerEntry): void {
    try {
      const fresh = !existsSync(this.path);
      if (fresh) mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      if (fresh) chmodSync(this.path, 0o600);
    } catch (error) {
      process.stderr.write(`coldsearch gateway: ledger write failed (${(error as Error).message})\n`);
    }
  }

  /** Totals per upstream and key for entries newer than `sinceMs` ago. */
  summarize(sinceMs: number, now: number = Date.now()): LedgerSummaryRow[] {
    let content: string;
    try {
      content = readFileSync(this.path, "utf8");
    } catch {
      return [];
    }
    const cutoff = now - sinceMs;
    const rows = new Map<string, LedgerSummaryRow>();
    for (const line of content.split("\n")) {
      if (!line) continue;
      let entry: LedgerEntry;
      try {
        entry = JSON.parse(line) as LedgerEntry;
      } catch {
        continue;
      }
      if (Date.parse(entry.ts) < cutoff) continue;
      const id = `${entry.upstream}\u0000${entry.key}`;
      const row =
        rows.get(id) ??
        { upstream: entry.upstream, key: entry.key, calls: 0, errors: 0, quota_errors: 0, usd: 0, credits: 0, last_call: entry.ts };
      row.calls += 1;
      if (!entry.ok) row.errors += 1;
      if (entry.error_class === "quota") row.quota_errors += 1;
      row.usd += entry.cost?.usd ?? 0;
      row.credits += entry.cost?.credits ?? 0;
      if (entry.ts > row.last_call) row.last_call = entry.ts;
      rows.set(id, row);
    }
    return [...rows.values()].sort((a, b) => a.upstream.localeCompare(b.upstream) || a.key.localeCompare(b.key));
  }
}
