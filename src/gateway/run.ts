import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig } from "../config.js";
import { resolveKeysConfig, type KeysConfig } from "../keys/config.js";
import type { KeysDeps } from "../keys/status.js";
import { createGatewayApi, refuseApiWithoutToken, serveDashboard } from "./api.js";
import { resolveGatewayConfig, type GatewayConfig, type GatewayMode } from "./config.js";
import { GatewayCore } from "./core.js";
import { createGatewayServer } from "./server.js";
import { loadSkills, type GatewaySkill } from "./skills.js";

export const GATEWAY_HELP = `coldsearch mcp - MCP gateway in front of search providers' own MCP servers

Usage:
  coldsearch mcp [options]            Serve one agent over stdio
  coldsearch mcp --http [options]     Serve many agents over HTTP at /mcp,
                                      and a dashboard at /dashboard

Options:
  -c, --config PATH   Config file with a [gateway] section
  --mode all|lazy     all: list every upstream tool; lazy: find/describe/call tools
                      (overrides [gateway] mode)
  --http              Serve streamable HTTP instead of stdio
  --host HOST         HTTP bind address (default: 127.0.0.1)
  --port N            HTTP port (default: 8787)
  --allow-rotate      With --http: let the dashboard and POST /api/keys/rotate
                      re-point a provider's key slot. Off by default; needs
                      COLDSEARCH_GATEWAY_TOKEN and a [keys] section
  -h, --help          Show this help

HTTP mode requires COLDSEARCH_GATEWAY_TOKEN when the bind address is not
loopback; clients then send "Authorization: Bearer <token>". The dashboard's
data (/api/) needs the token on every bind address, loopback included. A
gateway started without a token answers only requests whose Host header names
loopback, so a web page cannot reach it by resolving its own name here.

A non-loopback bind serves cleartext HTTP: the bearer token crosses the
network unprotected on every request. Front it with TLS (an authenticated
HTTPS endpoint); this gateway does not terminate TLS itself.
`;

interface GatewayCliOptions {
  configPath?: string;
  mode?: GatewayMode;
  http: boolean;
  host: string;
  port: number;
  allowRotate: boolean;
  help: boolean;
}

export function parseGatewayArgs(args: string[]): GatewayCliOptions {
  const options: GatewayCliOptions = { http: false, host: "127.0.0.1", port: 8787, allowRotate: false, help: false };
  const value = (index: number, flag: string): string => {
    const next = args[index + 1];
    if (next === undefined || next.startsWith("-")) throw new Error(`${flag} requires a value`);
    return next;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case "-c":
      case "--config":
        options.configPath = value(i++, arg);
        break;
      case "--mode": {
        const mode = value(i++, arg);
        if (mode !== "all" && mode !== "lazy") throw new Error('--mode must be "all" or "lazy"');
        options.mode = mode;
        break;
      }
      case "--http":
        options.http = true;
        break;
      case "--host":
        options.host = value(i++, arg);
        break;
      case "--port": {
        const port = Number(value(i++, arg));
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be 1-65535");
        options.port = port;
        break;
      }
      case "--allow-rotate":
        options.allowRotate = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown option for mcp: ${arg}`);
    }
  }
  if (options.allowRotate && !options.http && !options.help) {
    throw new Error("--allow-rotate applies to --http only: it enables rotation through the HTTP dashboard and API");
  }
  return options;
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/**
 * Whether a request's `Host` header *names* this machine's loopback
 * interface, with or without a port.
 *
 * The gate this feeds refuses DNS rebinding: a page served from
 * `attacker.example` that rebinds that name to 127.0.0.1 still sends
 * `Host: attacker.example`, because a browser fills `Host` with the URL's
 * host, so it is refused here. A request that arrives as `Host: localhost`
 * (or a loopback IP) is one a client asked for by that name; no remote page
 * can make this process receive its own hostname spelled `localhost`, and a
 * browser resolves `localhost` itself (RFC 6761), so an attacker's DNS
 * cannot aim another name at it.
 *
 * Resolving `localhost` here would not tighten the gate: the browser has
 * already resolved whatever name it used, and `Host` records that name, not
 * where some other name points. It would only add a DNS lookup to every
 * tokenless request and a new failure mode (a resolver that answers `::1`
 * for a server bound to `127.0.0.1`), without refusing one more request.
 * A name check is what this header can support; the token is what protects
 * the API when a request does come from elsewhere.
 */
export function hostHeaderIsLoopback(value: string | undefined): boolean {
  if (!value) return false;
  const text = value.trim().toLowerCase();
  if (text === "::1") return true; // A bare IPv6 literal, though HTTP requires brackets around one.
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close === -1) return false;
    const rest = text.slice(close + 1);
    return text.slice(0, close + 1) === "[::1]" && (rest === "" || /^:\d+$/.test(rest));
  }
  const name = text.replace(/:\d+$/, "");
  return name === "127.0.0.1" || name === "localhost";
}

/** The HTTP base URL for a bind address; an IPv6 literal is bracketed so browsers can parse it. */
export function gatewayBaseUrl(host: string, port: number): string {
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** How long an HTTP MCP session may sit without a request before it is closed. */
const SESSION_IDLE_MS = 30 * 60_000;

export interface HttpGatewayOptions {
  host: string;
  port: number;
  token?: string;
  /** The config's `[keys]` section, for the dashboard's key pools. Undefined when the config has none. */
  keys?: KeysConfig;
  /** Enable `POST /api/keys/rotate`. Requires `token` and `keys`. */
  allowRotate?: boolean;
  /** How the key endpoints reach secrets; tests supply a stand-in. */
  keysDeps?: KeysDeps;
  /** Where operator lines about a cleartext bind, closed sessions and rotation requests go. Default: stderr. */
  note?: (message: string) => void;
  /**
   * Close an MCP session after this long without a request, so a client that
   * disappears without a DELETE does not keep its transport and server alive
   * forever. Default: 30 minutes. Tests set it short.
   */
  sessionIdleMs?: number;
}

/**
 * Serve the gateway over HTTP. `/mcp` is streamable HTTP, one MCP session per
 * connected agent, all sharing `core`. `/api/*` is the JSON behind the
 * dashboard and takes the same bearer token as `/mcp`. `/dashboard` is the
 * page shell and `/healthz` a liveness answer; neither holds data, so both
 * are served without the token. Resolves once the server is listening.
 *
 * `/mcp` may run without a token on loopback. `/api/*` may not: started
 * without a token it refuses every request (see `refuseApiWithoutToken`),
 * and `allowRotate` without a token stops the start. A gateway started
 * without a token also answers only requests whose `Host` names loopback, so
 * a page that resolves its own hostname here (DNS rebinding) is refused.
 *
 * An MCP session idle for `sessionIdleMs` is closed and its entry removed, so
 * an agent that disappears without a DELETE does not hold a transport and
 * server forever; the closure is reported through `note`. Idle means the last
 * request finished that long ago: a request in flight, however long its tool
 * call runs, is never closed under. A token-protected bind on a non-loopback
 * address warns through `note` that the token crosses the network in
 * cleartext: TLS belongs in front.
 */
export async function startHttpGateway(
  core: GatewayCore,
  skills: GatewaySkill[],
  options: HttpGatewayOptions
): Promise<HttpServer> {
  if (!options.token && !isLoopback(options.host)) {
    throw new Error(
      `Refusing to serve on ${options.host} without a token: set COLDSEARCH_GATEWAY_TOKEN, or bind to 127.0.0.1`
    );
  }
  if (options.allowRotate && !options.token) {
    throw new Error("Refusing --allow-rotate without a token: set COLDSEARCH_GATEWAY_TOKEN");
  }
  if (options.allowRotate && !options.keys) {
    throw new Error("--allow-rotate needs a [keys] section in the config: there is no slot to rotate (see docs/components/keys.md)");
  }
  const note = options.note ?? ((message: string) => process.stderr.write(`coldsearch gateway: ${message}\n`));
  // There is no TLS here by design: the documented deployment fronts this
  // gateway with an authenticated HTTPS endpoint. Say so loudly, because a
  // public bind otherwise sends the bearer token in cleartext on every request.
  if (options.token && !isLoopback(options.host)) {
    note(
      `WARNING: serving cleartext HTTP on ${options.host}: COLDSEARCH_GATEWAY_TOKEN travels unencrypted over the network on every request. ` +
        "Put this gateway behind TLS (an authenticated HTTPS endpoint); do not expose it directly."
    );
  }
  const idleMs = options.sessionIdleMs ?? SESSION_IDLE_MS;
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const idleTimers = new Map<string, NodeJS.Timeout>();
  /** Requests each session is serving right now; its idle timer is off while this is above zero. */
  const inFlight = new Map<string, number>();
  const forgetSession = (id: string): void => {
    clearTimeout(idleTimers.get(id));
    idleTimers.delete(id);
    inFlight.delete(id);
    sessions.delete(id);
  };
  const armIdleTimer = (id: string, transport: StreamableHTTPServerTransport): void => {
    if (sessions.get(id) !== transport) return;
    clearTimeout(idleTimers.get(id));
    idleTimers.delete(id);
    // A request in flight is activity however long its tool call runs, so it
    // holds the timer off; endSessionRequest arms it when the last one returns.
    if ((inFlight.get(id) ?? 0) > 0) return;
    const timer = setTimeout(() => {
      idleTimers.delete(id);
      if (sessions.get(id) !== transport) return;
      sessions.delete(id);
      const idle = idleMs >= 60_000 ? `${Math.round(idleMs / 60_000)} min` : `${idleMs} ms`;
      note(`session ${id} closed after ${idle} idle`);
      void transport.close().catch(() => undefined);
    }, idleMs);
    timer.unref();
    idleTimers.set(id, timer);
  };
  /** Hold the idle timer off for the length of one request, so a slow call is never reaped. */
  const beginSessionRequest = (id: string, transport: StreamableHTTPServerTransport): void => {
    if (sessions.get(id) !== transport) return;
    clearTimeout(idleTimers.get(id));
    idleTimers.delete(id);
    inFlight.set(id, (inFlight.get(id) ?? 0) + 1);
  };
  const endSessionRequest = (id: string, transport: StreamableHTTPServerTransport): void => {
    const rest = (inFlight.get(id) ?? 0) - 1;
    if (rest > 0) inFlight.set(id, rest);
    else inFlight.delete(id);
    armIdleTimer(id, transport);
  };
  const api = createGatewayApi(core, {
    keys: options.keys,
    allowRotate: options.allowRotate,
    keysDeps: options.keysDeps,
    note,
  });

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const target = req.url ?? "/";
    const mark = target.indexOf("?");
    const path = mark === -1 ? target : target.slice(0, mark);
    const isApi = path.startsWith("/api/");
    if (path !== "/mcp" && path !== "/healthz" && path !== "/dashboard" && !isApi) {
      send(res, 404, { error: "Not found; the MCP endpoint is /mcp and the dashboard is /dashboard" });
      return;
    }
    // /api/ takes a token on every bind address, so it answers the same way
    // whatever Host a request carries.
    if (isApi && !options.token) {
      refuseApiWithoutToken(res);
      return;
    }
    // Everything else a tokenless gateway serves is only for loopback names:
    // otherwise a page that resolves its own hostname here (DNS rebinding)
    // could open MCP sessions and drive this machine's upstream keys.
    if (!options.token && !hostHeaderIsLoopback(req.headers.host)) {
      send(res, 403, {
        error:
          "This gateway was started without a token, so it answers only requests whose Host names loopback (127.0.0.1, ::1 or localhost). " +
          "Set COLDSEARCH_GATEWAY_TOKEN to reach it under another name",
      });
      return;
    }
    if (path === "/healthz") {
      send(res, 200, { ok: true });
      return;
    }
    if (path === "/dashboard") {
      serveDashboard(req, res);
      return;
    }
    if (options.token && !tokenMatches(req.headers.authorization, options.token)) {
      send(res, 401, { error: "Missing or wrong bearer token" });
      return;
    }
    if (isApi) {
      await api(req, res, path, new URLSearchParams(mark === -1 ? "" : target.slice(mark + 1)));
      return;
    }

    const sessionId = req.headers["mcp-session-id"];
    const sessionKey = typeof sessionId === "string" ? sessionId : undefined;
    const existing = sessionKey ? sessions.get(sessionKey) : undefined;
    if (existing && sessionKey) {
      if (req.method === "GET") {
        // A listen stream carries no work: it neither suspends the idle timer
        // nor resets it, so a client that only holds one is still closed idle.
        await existing.handleRequest(req, res);
        armIdleTimer(sessionKey, existing);
        return;
      }
      // A POST or a DELETE carries the work: a tool call can run for minutes, so
      // the timer is off while it runs and re-armed when it returns.
      beginSessionRequest(sessionKey, existing);
      try {
        await existing.handleRequest(req, res);
      } finally {
        endSessionRequest(sessionKey, existing);
      }
      return;
    }
    if (sessionKey) {
      send(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "Unknown session; reconnect" }, id: null });
      return;
    }
    if (req.method !== "POST") {
      send(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "Start with an initialize POST" }, id: null });
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, transport);
        armIdleTimer(id, transport);
      },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id) forgetSession(id);
    };
    await createGatewayServer(core, skills).connect(transport);
    await transport.handleRequest(req, res);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      process.stderr.write(`coldsearch gateway: request failed (${(error as Error).message})\n`);
      if (!res.headersSent) send(res, 500, { error: "Internal gateway error" });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });
  return server;
}

/** Entry point for `coldsearch mcp`. */
export async function runGatewayCli(args: string[]): Promise<void> {
  const options = parseGatewayArgs(args);
  if (options.help) {
    console.log(GATEWAY_HELP);
    return;
  }

  const loaded = loadConfig(options.configPath) as unknown as { gateway?: unknown; keys?: unknown };
  const config: GatewayConfig = resolveGatewayConfig(loaded.gateway);
  if (options.mode) config.mode = options.mode;

  const core = new GatewayCore(config);
  const skills = loadSkills(config.skillsDir);
  // stdout carries the protocol in stdio mode, so all operator output is stderr.
  const note = (message: string) => process.stderr.write(`coldsearch gateway: ${message}\n`);
  const summary = `${config.upstreams.length} upstreams (${config.upstreams.map((u) => u.name).join(", ")}), ${skills.length} skills, mode ${config.mode}, ledger ${config.ledgerPath}`;

  if (options.http) {
    const token = process.env.COLDSEARCH_GATEWAY_TOKEN?.trim() || undefined;
    // A [keys] section is optional here, but one that is present and wrong stops the start, naming the field.
    const keys = loaded.keys === undefined ? undefined : resolveKeysConfig(loaded.keys);
    const server = await startHttpGateway(core, skills, {
      host: options.host,
      port: options.port,
      token,
      keys,
      allowRotate: options.allowRotate,
    });
    const base = gatewayBaseUrl(options.host, options.port);
    note(`listening on ${base}/mcp${token ? " (bearer token required)" : ""}; ${summary}`);
    note(
      `dashboard at ${base}/dashboard; key pools ${keys ? keys.providers.map((item) => item.provider).join(", ") : "not configured"}; ` +
        `rotation over HTTP ${options.allowRotate ? "enabled" : "disabled"}`
    );
    if (!token) {
      note("no COLDSEARCH_GATEWAY_TOKEN set: /mcp answers anything on this machine without one, and the dashboard's data (/api/) is off until one is set");
    }
    const stop = () => {
      server.close();
      void core.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return;
  }

  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void core.close().finally(() => process.exit(0));
  };
  await createGatewayServer(core, skills).connect(transport);
  note(`serving on stdio; ${summary}`);
}
