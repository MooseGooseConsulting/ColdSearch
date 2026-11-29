import { APP_USER_AGENT } from "../app.js";
import { redact } from "../gateway/ledger.js";
import type { KeyProvider } from "./config.js";

/** What one key's account has left, as the provider reports it. */
export interface AllowanceReading {
  remaining: number;
  /** Size of the plan's allowance for the period; null when the provider reports only a balance. */
  limit: number | null;
  unit: "credits";
  /** When the current allowance lapses (ISO 8601), when the provider says. */
  period_end?: string;
}

/** The allowance could not be read; `unknown` says why, in words safe to print. */
export interface AllowanceUnknown {
  unknown: string;
}

export type Allowance = AllowanceReading | AllowanceUnknown;

export function isUnknown(allowance: Allowance): allowance is AllowanceUnknown {
  return "unknown" in allowance;
}

/** Origin of each provider's usage endpoint; absent for providers that have none for an ordinary key. */
export const USAGE_BASE_URLS: Partial<Record<KeyProvider, string>> = {
  firecrawl: "https://api.firecrawl.dev",
  tavily: "https://api.tavily.com",
  serper: "https://google.serper.dev",
};

const TIMEOUT_MS = 15_000;

/** Status codes that carry a redirect, followed by hand so the key stays on one origin. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** How many same-origin redirects a usage request follows before it is given up on. */
const MAX_REDIRECTS = 5;

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function field(value: unknown, name: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
}

/**
 * GET a usage endpoint and return its JSON body, or the reason it could not
 * be had. The key travels in a request header only, and the reason is built
 * from the status code or the transport error with the key redacted; the
 * response body is never quoted.
 *
 * Redirects are followed by hand, only while they stay on the origin of the
 * URL first asked. Following one to another host would hand that host the
 * credential header, which for a custom header such as Serper's `X-API-KEY`
 * would expose the account's key; an off-origin redirect is therefore
 * reported as unknown instead.
 */
async function getJson(url: string, headers: Record<string, string>, key: string): Promise<unknown | AllowanceUnknown> {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return { unknown: "usage endpoint URL is not valid" };
  }
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let target = url;
  for (let redirects = 0; ; redirects++) {
    let response: Response;
    try {
      response = await fetch(target, {
        headers: { Accept: "application/json", "User-Agent": APP_USER_AGENT, ...headers },
        signal,
        redirect: "manual",
      });
    } catch (error) {
      const err = error as Error & { cause?: { code?: string } };
      const detail = err.name === "TimeoutError" ? "timed out" : err.cause?.code ?? err.message;
      return { unknown: redact(`usage endpoint unreachable (${detail})`, [key]) };
    }
    if (!REDIRECT_STATUSES.has(response.status)) return await readResponse(response);
    // Release the redirect answer before the next hop.
    if (response.body) await response.body.cancel().catch(() => undefined);
    const location = response.headers.get("location");
    if (!location) return { unknown: `usage endpoint returned HTTP ${response.status} without a Location` };
    let next: URL;
    try {
      next = new URL(location, target);
    } catch {
      return { unknown: "usage endpoint returned an invalid Location" };
    }
    if (next.origin !== origin) {
      return { unknown: `usage endpoint redirected to another origin (${next.origin}), so the key was not sent there` };
    }
    if (redirects >= MAX_REDIRECTS) return { unknown: `usage endpoint redirected more than ${MAX_REDIRECTS} times` };
    target = next.href;
  }
}

/** A response that is not a redirect: its JSON body, or why it is not an allowance. */
async function readResponse(response: Response): Promise<unknown | AllowanceUnknown> {
  if (response.status === 401 || response.status === 403) {
    return { unknown: `key rejected by the usage endpoint (HTTP ${response.status})` };
  }
  if (response.status === 429) return { unknown: "usage endpoint rate limited (HTTP 429)" };
  if (!response.ok) return { unknown: `usage endpoint returned HTTP ${response.status}` };
  try {
    return await response.json();
  } catch {
    return { unknown: "usage endpoint did not return JSON" };
  }
}

function isReason(body: unknown): body is AllowanceUnknown {
  return !!body && typeof body === "object" && typeof (body as AllowanceUnknown).unknown === "string";
}

/**
 * Firecrawl: `GET /v2/team/credit-usage`. `planCredits` excludes coupon and
 * pay-as-you-go credits, so `remaining` can exceed `limit`. The response
 * names the authenticated team's plan and billing period but carries no team
 * identity, so two keys reporting the same schedule are not proof of one
 * allowance and are never merged.
 */
async function readFirecrawl(key: string, baseUrl: string): Promise<Allowance> {
  const body = await getJson(`${baseUrl}/v2/team/credit-usage`, { Authorization: `Bearer ${key}` }, key);
  if (isReason(body)) return body;
  const data = field(body, "data");
  const remaining = num(field(data, "remainingCredits"));
  if (remaining === undefined) return { unknown: "usage response has no data.remainingCredits" };
  const limit = num(field(data, "planCredits")) ?? null;
  const periodEnd = str(field(data, "billingPeriodEnd"));
  return { remaining, limit, unit: "credits", period_end: periodEnd };
}

/**
 * Tavily: `GET /usage`. The response carries no period dates. It reports the
 * account plan's balance and, per key, a usage count and an optional limit
 * (`null` when the key is unlimited). Tavily refuses requests at a key's own
 * limit even while the plan has credits left, so when the key reports a
 * finite limit the smaller of the two allowances is what a policy can use.
 */
async function readTavily(key: string, baseUrl: string): Promise<Allowance> {
  const body = await getJson(`${baseUrl}/usage`, { Authorization: `Bearer ${key}` }, key);
  if (isReason(body)) return body;
  const account = field(body, "account");
  const limit = num(field(account, "plan_limit"));
  const usage = num(field(account, "plan_usage"));
  if (limit === undefined || usage === undefined) {
    return { unknown: "usage response has no account.plan_limit and account.plan_usage" };
  }
  const keyLimit = num(field(field(body, "key"), "limit"));
  const keyUsage = num(field(field(body, "key"), "usage"));
  const planRemaining = limit - usage;
  const keyRemaining = keyLimit !== undefined && keyUsage !== undefined ? keyLimit - keyUsage : undefined;
  const remaining = keyRemaining !== undefined && keyRemaining < planRemaining ? keyRemaining : planRemaining;
  return { remaining, limit, unit: "credits" };
}

/**
 * Serper: `GET /account`. A prepaid balance with no plan size and no period.
 * Serper publishes no reference documentation; this path and its top-level
 * numeric `balance` are known from third-party sources only and unconfirmed
 * against a live account. Any other shape is returned as unknown.
 */
async function readSerper(key: string, baseUrl: string): Promise<Allowance> {
  const body = await getJson(`${baseUrl}/account`, { "X-API-KEY": key }, key);
  if (isReason(body)) return body;
  const balance = num(field(body, "balance"));
  if (balance === undefined) return { unknown: "account response has no balance" };
  return { remaining: balance, limit: null, unit: "credits" };
}

const READERS: Partial<Record<KeyProvider, (key: string, baseUrl: string) => Promise<Allowance>>> = {
  firecrawl: readFirecrawl,
  tavily: readTavily,
  serper: readSerper,
};

/** True when the provider has a usage endpoint an ordinary key can call. */
export function hasBalanceEndpoint(provider: KeyProvider): boolean {
  return READERS[provider] !== undefined;
}

/** Why a provider without a usage endpoint reports no allowance. */
export function noEndpointReason(provider: KeyProvider): string {
  return `${provider} has no balance endpoint for an ordinary key`;
}

/**
 * Ask a provider how much allowance the account behind `key` has left.
 *
 * Never throws: a failure is returned as `{ unknown }` with a reason that
 * holds no key material. For a provider with no usage endpoint (exa,
 * parallel) it returns `{ unknown }` without making a request; callers that
 * know this need not resolve the key at all.
 */
export async function readAllowance(provider: KeyProvider, key: string, baseUrl?: string): Promise<Allowance> {
  const reader = READERS[provider];
  const origin = baseUrl ?? USAGE_BASE_URLS[provider];
  if (!reader || !origin) return { unknown: noEndpointReason(provider) };
  return reader(key, origin.replace(/\/+$/, ""));
}
