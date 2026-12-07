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
  /** File holding this attempt's tool request and result (not a wire capture), relative to the payload directory. */
  payload?: string;
  /** Native tools only: pages this call read without a provider. Each is a page no provider was paid for. */
  pages?: number;
}

const ARGS_LIMIT = 2000;
const ERROR_LIMIT = 300;

/**
 * Replace every known secret value in `text` so it cannot reach disk.
 *
 * Every non-empty value is replaced, whatever its length. A configured
 * credential is a credential at four characters as much as at forty, and a
 * length floor is exactly what lets the short ones through. A very short
 * value also occurs inside unrelated words, so its text comes back as
 * `[redacted]` too; the set holds the keys this gateway was configured with,
 * so that over-redaction is bounded by the keys in use and is the price of
 * keeping every one of them off disk.
 */
export function redact(text: string, secrets: Iterable<string>): string {
  // Longest first, in one pass: when one secret contains another, replacing
  // the shorter one first would leave the rest of the longer value behind.
  // One regex pass also means a replacement is never scanned again.
  const known = [
    ...new Set(
      [...secrets].flatMap((secret) => {
        if (!secret) return [];
        // A query credential reaches a provider in whichever form the URL
        // writer gave it: the raw value, encodeURIComponent/encodeURI output,
        // or URLSearchParams' form-encoded value, where a space is "+" and the
        // escape set differs. A credential holding a quote, a backslash or a
        // control character also reaches a JSON body in the escaped form
        // JSON.stringify wrote, which is what the ledger's `args` string and
        // the payload file hold. Redact every one of them.
        const formEncoded = new URLSearchParams([["v", secret]]).toString().slice(2);
        const jsonEscaped = JSON.stringify(secret).slice(1, -1);
        return [secret, encodeURIComponent(secret), encodeURI(secret), formEncoded, jsonEscaped];
      })
    ),
  ].sort((left, right) => right.length - left.length);
  if (known.length === 0) return text;
  const pattern = new RegExp(known.map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return text.replace(pattern, "[redacted]");
}

function numberAt(text: string, pattern: RegExp): number | undefined {
  const match = text.match(pattern);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Pull the vendor-reported cost out of a tool result. Vendors put it in
 * different places: Parallel in `_meta["parallel/usage"].cost_usd`, Exa as
 * `costDollars.total` and Firecrawl as `creditsUsed` inside the returned JSON.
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
  if (record.structuredContent !== undefined) parts.push(JSON.stringify(record.structuredContent));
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
      const body = redact(JSON.stringify({ ...entry, request, response }, null, 2), secrets);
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
      text = JSON.stringify(args);
    } catch {
      text = "[unserializable arguments]";
    }
    text = redact(text, secrets);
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
      if (!existsSync(this.path)) mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      // `mode` above applies only when the file is created. A ledger that
      // already existed, or was made by hand, may be readable by other local
      // users, and the line just appended is as private as a new file's, so
      // its mode is tightened to the created-file mode every time.
      try {
        chmodSync(this.path, 0o600);
      } catch {
        // A file this process may write but not chmod is still worth writing to.
      }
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
