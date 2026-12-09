import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "../config.js";
import { resolveGatewayConfig, type GatewayConfig, type GatewayMode } from "./config.js";
import { defaultConnector, GatewayCore } from "./core.js";
import { formatToolReports, listUpstreamTools } from "./profiles.js";
import { createGatewayServer } from "./server.js";
import { loadSkills, type GatewaySkill } from "./skills.js";

export const GATEWAY_HELP = `coldsearch mcp - Serve ColdSearch tools and skills over MCP

Usage:
  coldsearch mcp [options]            Serve one agent over stdio
  coldsearch mcp --http [options]     Serve many agents over HTTP at /mcp
  coldsearch mcp --list-tools         Print what each upstream offers and exposes

Options:
  -c, --config PATH   Config file with a [gateway] section
  --mode all|lazy     all: list every upstream tool; lazy: find/describe/call tools
                      (overrides [gateway] mode)
  --http              Serve streamable HTTP instead of stdio
  --host HOST         HTTP bind address (default: 127.0.0.1)
  --port N            HTTP port (default: 8787)
  --list-tools        Per upstream: tools offered, tools exposed after the
                      include/exclude lists, and their names. Reads tool lists
                      only; calls no tool. Then exits
  --json              With --list-tools: print JSON
  -h, --help          Show this help

HTTP mode requires COLDSEARCH_GATEWAY_TOKEN when the bind address is not
loopback; clients then send "Authorization: Bearer <token>".
`;

interface GatewayCliOptions {
  configPath?: string;
  mode?: GatewayMode;
  http: boolean;
  host: string;
  port: number;
  help: boolean;
  listTools: boolean;
  json: boolean;
}

export function parseGatewayArgs(args: string[]): GatewayCliOptions {
  const options: GatewayCliOptions = { http: false, host: "127.0.0.1", port: 8787, help: false, listTools: false, json: false };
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
      case "--list-tools":
        options.listTools = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown option for mcp: ${arg}`);
    }
  }
  if (options.json && !options.listTools) throw new Error("--json is only for --list-tools");
  return options;
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Serve the gateway over Streamable HTTP. The SDK handles both protocol eras
 * and each request uses the same ColdSearch core.
 */
export async function startHttpGateway(
  core: GatewayCore,
  skills: GatewaySkill[],
  options: { host: string; port: number; token?: string }
): Promise<HttpServer> {
  if (!options.token && !isLoopback(options.host)) {
    throw new Error(
      `Refusing to serve on ${options.host} without a token: set COLDSEARCH_GATEWAY_TOKEN, or bind to 127.0.0.1`
    );
  }
  const reportError = (error: Error) => {
    process.stderr.write(`coldsearch gateway: request failed (${error.message})\n`);
  };
  // The SDK's legacy HTTP fallback is stateless. The supported operations
  // work in the legacy client test. Session-dependent harness flows still
  // need checking against the deployed endpoint.
  const mcp = createMcpHandler(() => createGatewayServer(core, skills), {
    legacy: "stateless",
    onerror: reportError,
  });
  const handleMcp = toNodeHandler(mcp, { onerror: reportError });
  const validateLocalHost = localhostHostValidation();
  const validateLocalOrigin = localhostOriginValidation();

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/healthz") {
      send(res, 200, { ok: true });
      return;
    }
    if (path !== "/mcp") {
      send(res, 404, { error: "Not found; the MCP endpoint is /mcp" });
      return;
    }
    if (options.token && !tokenMatches(req.headers.authorization, options.token)) {
      send(res, 401, { error: "Missing or wrong bearer token" });
      return;
    }

    if (!options.token && (!validateLocalHost(req, res) || !validateLocalOrigin(req, res))) return;
    await handleMcp(req, res);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      reportError(error as Error);
      if (!res.headersSent) send(res, 500, { error: "Internal gateway error" });
      else res.destroy();
    });
  });
  server.once("close", () => {
    void mcp.close().catch(reportError);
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

  const raw = (loadConfig(options.configPath) as unknown as { gateway?: unknown }).gateway;
  const config: GatewayConfig = resolveGatewayConfig(raw);
  if (options.mode) config.mode = options.mode;

  if (options.listTools) {
    const reports = await listUpstreamTools(config, { connector: defaultConnector });
    console.log(options.json ? JSON.stringify(reports, null, 2) : formatToolReports(reports));
    return;
  }

  const core = new GatewayCore(config);
  const skills = loadSkills(config.skillsDir);
  // stdout carries the protocol in stdio mode, so all operator output is stderr.
  const note = (message: string) => process.stderr.write(`coldsearch gateway: ${message}\n`);
  const summary = `${config.upstreams.length} upstreams (${config.upstreams.map((u) => u.name).join(", ")}), ${skills.length} skills, mode ${config.mode}, ledger ${config.ledgerPath}`;

  if (options.http) {
    const token = process.env.COLDSEARCH_GATEWAY_TOKEN?.trim() || undefined;
    const server = await startHttpGateway(core, skills, { host: options.host, port: options.port, token });
    note(`listening on http://${options.host}:${options.port}/mcp${token ? " (bearer token required)" : ""}; ${summary}`);
    const stop = () => {
      server.close();
      void core.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return;
  }

  const stdio = serveStdio(() => createGatewayServer(core, skills), {
    onerror: (error) => note(`stdio failed (${error.message})`),
  });
  process.stdin.once("end", () => {
    void stdio.close().finally(() => core.close()).catch((error: Error) => {
      note(`stdio shutdown failed (${error.message})`);
      process.exitCode = 1;
    });
  });
  note(`serving on stdio; ${summary}`);
}
