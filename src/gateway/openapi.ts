import { readFile } from "node:fs/promises";
import type { ReadableStreamReadResult } from "node:stream/web";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { parse as parseYaml } from "yaml";
import { APP_USER_AGENT } from "../app.js";
import type { UpstreamConfig } from "./config.js";
import type { UpstreamClient } from "./core.js";

type Json = Record<string, unknown>;

/** A parameter's tool argument name, and the name and location it goes on the wire as. */
interface ParameterRef {
  arg: string;
  name: string;
}

/** A header parameter's argument and wire names, its simple-style `explode`, and whether it is required. */
interface HeaderParameter extends ParameterRef {
  explode: boolean;
  required: boolean;
}

/** A query parameter's argument and wire names, with the style it is encoded in and whether it is required. */
interface QueryParameter extends ParameterRef {
  style: string;
  explode: boolean;
  required: boolean;
}

interface Operation {
  tool: Tool;
  method: string;
  path: string;
  /** Absolute base URL declared on the operation, or else on its path. */
  server?: string;
  pathParams: ParameterRef[];
  queryParams: QueryParameter[];
  /** `in: header` parameters, by the wire header name the document gives. */
  headerParams: HeaderParameter[];
  /** Body properties lifted to top-level arguments, or undefined when the body is passed as an argument. */
  bodyFields?: string[];
  /** The argument that carries an unlifted body, chosen so it collides with no parameter name. */
  bodyArg?: string;
  /** The operation declares a JSON body. */
  hasBody: boolean;
  /** The document requires the body (`requestBody.required`), not merely allows it. */
  bodyRequired: boolean;
}

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"] as const;
const SPEC_TTL_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const DESCRIPTION_LIMIT = 2000;
const REF_DEPTH_LIMIT = 12;

/** An operation with the base URL its calls go to, after the precedence in `loadOperations`. */
interface ResolvedOperation extends Operation {
  base: string;
}

const specCache = new Map<string, { at: number; operations: ResolvedOperation[] }>();

/**
 * Replace local `$ref`s with what they point to. A reference that recurses,
 * or nests deeper than any real request needs, becomes an open object so the
 * schema stays finite.
 */
function deref(node: unknown, root: Json, seen: string[] = []): unknown {
  if (Array.isArray(node)) return node.map((item) => deref(item, root, seen));
  if (!node || typeof node !== "object") return node;
  const record = node as Json;
  const ref = record.$ref;
  if (typeof ref === "string") {
    if (!ref.startsWith("#/") || seen.includes(ref) || seen.length >= REF_DEPTH_LIMIT) return {};
    let target: unknown = root;
    for (const part of ref.slice(2).split("/")) {
      target = (target as Json | undefined)?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
    }
    return deref(target ?? {}, root, [...seen, ref]);
  }
  const out: Json = {};
  for (const [key, value] of Object.entries(record)) out[key] = deref(value, root, seen);
  return out;
}

function toolName(method: string, path: string, operationId: unknown, taken: Set<string>): string {
  const slug = (text: string) => text.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  // Generated ids (FastAPI's `search_v1_search_post`) repeat the path and end
  // in the method; for those, and for any id past 32 characters, the method
  // and path read better and stay unique.
  const id = typeof operationId === "string" ? slug(operationId) : "";
  const generated = id.toLowerCase().endsWith(`_${method}`);
  let base = id && !generated && id.length <= 32 ? id : `${method}_${slug(path)}`;
  base = base.slice(0, 48) || `${method}_root`;
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base.slice(0, 45)}_${n}`;
  taken.add(name);
  return name;
}

/**
 * The first `servers` URL declared on a document, path or operation, when it
 * is usable as it stands: absolute, with no `{variable}` left to fill in.
 */
function serverOf(node: Json | undefined): string | undefined {
  const url = ((node?.servers as Json[] | undefined)?.[0]?.url as string | undefined) ?? undefined;
  return typeof url === "string" && /^https?:\/\/[^{}]+$/.test(url) ? url : undefined;
}

/** A base URL in one spelling, so two documents naming the same host compare equal. */
function baseOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return url.replace(/\/+$/, "");
  }
}

/** The origin (scheme, host and port) of an absolute URL, or undefined when it is not one. */
function originOf(url: string): string | undefined {
  return URL.canParse(url) ? new URL(url).origin : undefined;
}

/** Turn every operation in an OpenAPI document into a tool definition. */
export function operationsFromSpec(spec: Json, taken: Set<string> = new Set()): Operation[] {
  const operations: Operation[] = [];
  const paths = (spec.paths ?? {}) as Record<string, Json>;

  for (const [path, item] of Object.entries(paths)) {
    for (const method of METHODS) {
      const raw = item?.[method] as Json | undefined;
      if (!raw) continue;

      // A parameter is identified by its name and location, so an operation
      // parameter overrides a path-level one with the same pair. Two locations
      // may carry the same wire name (a `version` query and header), so an
      // argument name already in use is qualified by its location.
      const declared = new Map<string, Json>();
      for (const entry of [...((item.parameters as unknown[]) ?? []), ...((raw.parameters as unknown[]) ?? [])]) {
        const param = deref(entry, spec) as Json;
        const name = param.name;
        if (typeof name !== "string" || (param.in !== "path" && param.in !== "query" && param.in !== "header")) continue;
        declared.set(`${param.in}:${name}`, param);
      }

      const properties: Json = {};
      const required: string[] = [];
      const pathParams: ParameterRef[] = [];
      const queryParams: QueryParameter[] = [];
      const headerParams: HeaderParameter[] = [];
      const takenArguments = new Set<string>();
      for (const param of declared.values()) {
        const wire = param.name as string;
        const location = param.in as "path" | "query" | "header";
        let arg = wire;
        if (takenArguments.has(arg)) arg = `${wire}_${location}`;
        for (let n = 2; takenArguments.has(arg); n++) arg = `${wire}_${location}_${n}`;
        takenArguments.add(arg);
        const schema = { ...((param.schema as Json) ?? { type: "string" }) };
        if (typeof param.description === "string" && schema.description === undefined) schema.description = param.description;
        properties[arg] = schema;
        if (location === "path") {
          pathParams.push({ arg, name: wire });
          required.push(arg);
        } else if (location === "query") {
          // A query parameter is `form` unless the document names another
          // style, and `form` and `deepObject` explode unless told otherwise.
          const style = typeof param.style === "string" ? param.style : "form";
          const requiredParam = param.required === true;
          queryParams.push({ arg, name: wire, style, required: requiredParam, explode: param.explode === undefined ? style === "form" || style === "deepObject" : param.explode === true });
          if (requiredParam) required.push(arg);
        } else {
          const requiredParam = param.required === true;
          headerParams.push({ arg, name: wire, explode: param.explode === true, required: requiredParam });
          if (requiredParam) required.push(arg);
        }
      }

      const requestBody = deref(raw.requestBody, spec) as Json | undefined;
      const content = requestBody?.content as Json | undefined;
      const jsonBody = content?.["application/json"] as Json | undefined;
      // `requestBody.required` defaults to false: a body the document only
      // allows cannot be required of every call, nor can its own required
      // properties, since the call may leave the whole body out.
      const bodyRequired = requestBody?.required === true;
      // The gateway sends a JSON body or none. An operation whose declared
      // body is another media type (multipart/form-data for an upload, a form
      // post) would go out bodyless and could not succeed, so it is withheld
      // from discovery rather than offered as a tool that always fails.
      if (content && !jsonBody) continue;
      const bodySchema = jsonBody?.schema as Json | undefined;
      let bodyFields: string[] | undefined;
      let bodyArg: string | undefined;
      if (bodySchema) {
        const bodyProps = bodySchema.properties as Json | undefined;
        const liftable =
          bodySchema.type === "object" && bodyProps && !Object.keys(bodyProps).some((key) => key in properties);
        if (liftable) {
          bodyFields = Object.keys(bodyProps);
          Object.assign(properties, bodyProps);
          if (bodyRequired) for (const key of (bodySchema.required as string[] | undefined) ?? []) required.push(key);
        } else {
          // A parameter may already own the name `body`; the unlifted body then
          // takes the same location-qualified name a colliding parameter would,
          // so the two values keep separate arguments and each goes where it
          // belongs. `bodyArg` is what `callTool` reads the body from.
          bodyArg = "body";
          if (takenArguments.has(bodyArg)) bodyArg = "body_body";
          for (let n = 2; takenArguments.has(bodyArg); n++) bodyArg = `body_body_${n}`;
          takenArguments.add(bodyArg);
          properties[bodyArg] = bodySchema;
          if (bodyRequired) required.push(bodyArg);
        }
      }

      const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
      const detail = typeof raw.description === "string" ? raw.description.trim() : "";
      const description = `${method.toUpperCase()} ${path}${summary ? ` — ${summary}` : ""}${detail && detail !== summary ? `\n${detail}` : ""}`;

      operations.push({
        tool: {
          name: toolName(method, path, raw.operationId, taken),
          description: description.slice(0, DESCRIPTION_LIMIT),
          inputSchema: { type: "object", properties: properties as Record<string, object>, ...(required.length ? { required: [...new Set(required)] } : {}) },
          annotations: { readOnlyHint: method === "get" || method === "head" },
        },
        method,
        path,
        server: serverOf(raw) ?? serverOf(item),
        pathParams,
        queryParams,
        headerParams,
        bodyFields,
        bodyArg,
        hasBody: Boolean(bodySchema),
        bodyRequired,
      });
    }
  }
  return operations;
}

async function loadSpec(location: string): Promise<Json> {
  let text: string;
  if (/^https?:\/\//.test(location)) {
    const response = await fetch(location, { headers: { "User-Agent": APP_USER_AGENT }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`could not fetch API spec ${location}: HTTP ${response.status}`);
    text = await response.text();
  } else {
    text = await readFile(location, "utf8");
  }
  const spec = (text.trimStart().startsWith("{") ? JSON.parse(text) : parseYaml(text)) as Json;
  if (!spec || typeof spec !== "object" || !spec.paths) throw new Error(`API spec ${location} has no paths`);
  return spec;
}

/**
 * Operations of every document, in order, each with the base URL its calls
 * go to. Precedence: a server on the operation, then on its path, then the
 * document's own server when the upstream lists more than one document, then
 * the upstream's `url`. With a single document the upstream's `url` outranks
 * the document's server, which is how a config points at a regional or
 * self-hosted base. A later operation with the same method, base URL and
 * path as an earlier one is dropped; the same path on two hosts is kept twice.
 *
 * A document fetched over the network may not choose the host that receives
 * the upstream's key: its servers are honored only on the origin in `url`. A
 * local document is a file the operator supplied and reviewed, so its servers
 * may name another host.
 */
async function loadOperations(locations: string[], url: string): Promise<ResolvedOperation[]> {
  const cacheKey = [url, ...locations].join("\n");
  const cached = specCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SPEC_TTL_MS) return cached.operations;
  const taken = new Set<string>();
  const seen = new Set<string>();
  const operations: ResolvedOperation[] = [];
  const configuredOrigin = originOf(url);
  const specs = await Promise.all(locations.map(loadSpec));
  for (const [index, spec] of specs.entries()) {
    // A remote document may not choose where the key goes. A local file is the
    // operator's own, reviewed content, and may name another host.
    const remote = /^https?:\/\//i.test(locations[index]);
    const documentServer = locations.length > 1 ? serverOf(spec) : undefined;
    for (const operation of operationsFromSpec(spec, taken)) {
      const declared = operation.server ?? documentServer;
      const allowed = !remote || !declared || originOf(declared) === configuredOrigin;
      const base = baseOf(allowed && declared ? declared : url);
      const id = `${operation.method} ${base}${operation.path}`;
      if (seen.has(id)) continue;
      seen.add(id);
      operations.push({ ...operation, base });
    }
  }
  specCache.set(cacheKey, { at: Date.now(), operations });
  return operations;
}

/** Headers the gateway writes itself on every request, whatever the document declares. */
const TRANSPORT_HEADERS = new Set(["content-type", "content-length", "host", "connection", "transfer-encoding"]);

/**
 * Why a tool argument may not set this request header, or undefined when it
 * may. Credentials and the headers a config fixes belong to the operator.
 */
function reservedHeader(name: string, upstream: UpstreamConfig): string | undefined {
  const lower = name.toLowerCase();
  if (upstream.auth === "header" && lower === upstream.authName.toLowerCase()) {
    return `it carries ${upstream.name}'s key, which the gateway supplies`;
  }
  if (lower === "authorization" || lower === "proxy-authorization") {
    return "credentials come from the gateway's key list, never from tool arguments";
  }
  if (Object.keys(upstream.headers).some((key) => key.toLowerCase() === lower)) {
    return `the gateway's config fixes it for every ${upstream.name} request`;
  }
  if (TRANSPORT_HEADERS.has(lower)) return "the gateway sets it for every request";
  return undefined;
}

/** The tool as agents see it: without the arguments that would set a reserved header. */
function withoutArguments(tool: Tool, names: string[]): Tool {
  if (names.length === 0) return tool;
  const schema = tool.inputSchema;
  const properties = Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([key]) => !names.includes(key)));
  const required = (schema.required ?? []).filter((key) => !names.includes(key));
  const { required: _dropped, ...rest } = schema;
  return { ...tool, inputSchema: { ...rest, properties, ...(required.length ? { required } : {}) } };
}

function errorText(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** One server-sent event. `id` is present when the upstream sent one, so a cut-short stream can be resumed. */
interface StreamEvent {
  event: string;
  data: unknown;
  id?: string;
}

/**
 * Parse one event block. `data` lines are joined and parsed as JSON when they
 * parse; an event without `event:` is a "message". A block with neither a
 * name nor data (a comment or keep-alive) yields nothing.
 */
function parseEvent(block: string): StreamEvent | undefined {
  let event: string | undefined;
  let id: string | undefined;
  const data: string[] = [];
  for (const line of block.split(/\r\n|\r|\n/)) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    else if (field === "id") id = value;
  }
  if (event === undefined && data.length === 0) return undefined;
  let parsed: unknown = data.length ? data.join("\n") : null;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      // Not JSON (plain text, or a marker such as "[DONE]"): keep the text.
    }
  }
  return { event: event ?? "message", data: parsed, ...(id !== undefined ? { id } : {}) };
}

/**
 * Read an event stream until the upstream closes it, `deadline` (epoch ms)
 * passes, or `maxBytes` have arrived. Returns the complete events received;
 * `cut` says what stopped the read early, and an event still arriving at
 * that moment is left out.
 *
 * Lines end with CRLF, LF or CR, and a blank line of any ending dispatches
 * the event. A CR at the end of a chunk waits for the next chunk, so a CRLF
 * split between two writes stays one terminator.
 *
 * The deadline is checked before every read and again before a read result is
 * accepted, so a stream held back past it cannot deliver events as if it were
 * in time. The timer only interrupts a read already waiting.
 *
 * A connection that breaks partway is a `dropped` cut, with the transport's
 * message in `reason`, when at least one complete event arrived: those events
 * may hold the run id or event `id` the caller needs to poll or resume. A
 * stream that breaks before its first complete event throws.
 */
async function readEventStream(
  body: ReadableStream<Uint8Array>,
  deadline: number,
  maxBytes: number
): Promise<{ events: StreamEvent[]; cut?: "time" | "bytes" | "dropped"; reason?: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events: StreamEvent[] = [];
  let pending = "";
  let lines: string[] = [];
  let bytes = 0;
  let cut: "time" | "bytes" | "dropped" | undefined;
  let reason: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<"time">((resolve) => {
    timer = setTimeout(() => resolve("time"), Math.max(0, deadline - Date.now()));
  });

  /** Each empty line ends the event: parse what its lines hold and start the next. */
  const takeLine = (text: string) => {
    if (text !== "") {
      lines.push(text);
      return;
    }
    const event = parseEvent(lines.join("\n"));
    lines = [];
    if (event) events.push(event);
  };

  /** Emit the complete logical lines in `pending`, keeping a trailing CR for the next chunk. */
  const drain = (final: boolean) => {
    let start = 0;
    let index = 0;
    while (index < pending.length) {
      const char = pending[index];
      if (char !== "\n" && char !== "\r") {
        index++;
        continue;
      }
      if (char === "\r" && index + 1 === pending.length && !final) break;
      takeLine(pending.slice(start, index));
      index += char === "\r" && pending[index + 1] === "\n" ? 2 : 1;
      start = index;
    }
    pending = pending.slice(start);
  };

  try {
    while (!cut) {
      if (Date.now() >= deadline) {
        cut = "time";
        break;
      }
      let next: ReadableStreamReadResult<Uint8Array> | "time";
      try {
        next = await Promise.race([reader.read(), expired]);
      } catch (error) {
        if (events.length === 0) throw error;
        cut = "dropped";
        reason = (error as Error).message || String(error);
        break;
      }
      if (next === "time") {
        cut = "time";
        break;
      }
      if (next.done) break;
      // A read can resolve after the deadline; that chunk is not accepted.
      if (Date.now() >= deadline) {
        cut = "time";
        break;
      }
      let chunk = next.value;
      // Stop at the budget as soon as it is used up, even when the stream has
      // not sent another chunk to trigger the next read.
      if (bytes + chunk.byteLength >= maxBytes) {
        chunk = chunk.subarray(0, maxBytes - bytes);
        cut = "bytes";
      }
      bytes += chunk.byteLength;
      pending += decoder.decode(chunk, { stream: true });
      drain(false);
    }
    if (!cut) {
      // The stream ended: the last line need not end with a terminator, and
      // the last event need not be followed by a blank line.
      pending += decoder.decode();
      drain(true);
      if (pending !== "") takeLine(pending);
      const event = parseEvent(lines.join("\n"));
      if (event) events.push(event);
    }
  } finally {
    clearTimeout(timer);
    if (cut) await reader.cancel().catch(() => undefined);
  }
  return { events, cut, reason };
}

const TEXT_TYPE = /^text\/|[/+](?:json|xml)$|^application\/(?:x-ndjson|jsonl|javascript|yaml|x-yaml|x-www-form-urlencoded)$/;
const BINARY_TYPE = /^(?:image|audio|video|font)\/|^application\/(?:pdf|zip|gzip|x-gzip)$/;
const REDIRECT_LIMIT = 5;

/**
 * `fetch` with redirects followed here, so a redirect that leaves the origin
 * the request started on drops the upstream's credentials before the next
 * hop: the key's header and query parameter, and the headers the config
 * fixes. A redirect on the same origin keeps them, as an API that moves a
 * path within its own host expects.
 */
async function fetchFollowingRedirects(
  url: URL,
  init: { method: string; headers: Headers; body?: string; signal: AbortSignal },
  credentials: { headers: ReadonlySet<string>; query?: string }
): Promise<Response> {
  const origin = url.origin;
  let current = url;
  let method = init.method;
  let body = init.body;
  let headers = new Headers(init.headers);
  for (let hop = 0; ; hop++) {
    const response = await fetch(current, { method, headers, body, signal: init.signal, redirect: "manual" });
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (!location) return response;
    await response.body?.cancel().catch(() => undefined);
    if (hop >= REDIRECT_LIMIT) throw new Error(`the upstream redirected more than ${REDIRECT_LIMIT} times`);
    const next = new URL(location, current);
    if (next.origin !== origin) {
      headers = new Headers([...headers].filter(([name]) => !credentials.headers.has(name.toLowerCase())));
      if (credentials.query) next.searchParams.delete(credentials.query);
    }
    // A 303, and a 301/302 answering a POST, turn the request into a GET; 307
    // and 308 expect the same method and body again.
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      headers.delete("content-type");
      headers.delete("content-length");
    }
    current = next;
  }
}

/** The response's media type without parameters, lower-cased; "" when it names none. */
function mediaType(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
}

/**
 * Read a response body that is not an event stream. Text comes back as
 * text. A body declared as an image, audio, video, font, PDF or archive, or
 * one of an undeclared or unknown type that is not valid UTF-8 text, is
 * counted and dropped: `binary` then holds its size in bytes.
 */
async function readBody(response: Response): Promise<{ text: string } | { binary: number }> {
  const type = mediaType(response);
  // A declared image, audio, video, font, PDF or archive is dropped even when
  // its name also looks like text, as `image/svg+xml` does.
  if (BINARY_TYPE.test(type)) {
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) size += (chunk as Uint8Array).byteLength;
    }
    return { binary: size };
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (TEXT_TYPE.test(type)) return { text: bytes.toString("utf8") };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\u0000") ? { binary: bytes.byteLength } : { text };
  } catch {
    return { binary: bytes.byteLength };
  }
}

function binaryNotice(type: string, size: number): string {
  return `The response body is ${type || "binary with no declared content type"}, ${size} bytes. The gateway does not pass binary bodies through, so it was dropped. If this operation can answer with a URL, base64 inside JSON or a text format, ask for that.`;
}

/** One item of a `simple`, `form` or delimited value: null as empty, an object as JSON, anything else as text. */
function scalarText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * An OpenAPI `simple` style header value. Arrays are comma-separated; an
 * object alternates keys and values (`region,eu,tier,fast`), or joins them as
 * `key=value` pairs when the parameter is exploded.
 */
function headerValue(value: unknown, explode: boolean): string {
  if (Array.isArray(value)) return value.map(scalarText).join(",");
  if (value !== null && typeof value === "object") {
    const pairs = Object.entries(value as Json).map(([key, item]) => (explode ? `${key}=${scalarText(item)}` : `${key},${scalarText(item)}`));
    return pairs.join(",");
  }
  return String(value);
}

/**
 * One query argument's wire name/value pairs in its declared style: an
 * exploded `form` array repeats the name and spreads an object's properties,
 * `deepObject` brackets each property, and a non-exploded or delimited value
 * joins its parts.
 */
function queryPairs(param: QueryParameter, value: unknown): [string, string][] {
  if (Array.isArray(value)) {
    if (param.style === "form" && param.explode) return value.map((item) => [param.name, scalarText(item)]);
    const delimiter = param.style === "spaceDelimited" ? " " : param.style === "pipeDelimited" ? "|" : ",";
    return [[param.name, value.map(scalarText).join(delimiter)]];
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Json);
    if (param.style === "deepObject") return entries.map(([key, item]) => [`${param.name}[${key}]`, scalarText(item)]);
    if (param.style === "form" && param.explode) return entries.map(([key, item]) => [key, scalarText(item)]);
    const delimiter = param.style === "spaceDelimited" ? " " : param.style === "pipeDelimited" ? "|" : ",";
    return [[param.name, entries.flatMap(([key, item]) => [key, scalarText(item)]).join(delimiter)]];
  }
  return [[param.name, String(value)]];
}

/**
 * Connect to an upstream by its OpenAPI documents: every operation becomes a
 * tool whose arguments are the operation's path, query, header and body
 * parameters, and a call is one HTTP request with the key in the configured
 * header or query parameter.
 *
 * - A header parameter is sent when the agent supplies it. One that would set
 *   the key's header, `Authorization`, a header the config fixes, or a header
 *   the gateway writes itself is not offered, and a call that supplies it is
 *   refused before any request is made. A required path, query or header
 *   parameter the call leaves out is refused the same way. Arrays and objects
 *   are sent in OpenAPI's `simple` style, not as JSON.
 * - A `requestBody` is sent as JSON when the call supplies it. A body the
 *   document only allows is left off the request entirely; one it requires is
 *   always sent, as `{}` when it is lifted and the call supplies no fields. An
 *   unlifted required body the call omits is refused. An unlifted body is the
 *   `body` argument, or `body_body` when a path, query or header parameter
 *   already uses that name, so each value has its own argument.
 * - Two parameters that share a wire name in different locations become
 *   `<name>` and `<name>_<location>` arguments, each sent only where it
 *   belongs.
 * - A `text/event-stream` response is read to its end, or to the upstream's
 *   `streamTimeoutMs` (counted from when the request was sent) or
 *   `streamMaxBytes`, and returned as a JSON array of `{event, data}`. A
 *   second text item says so when a limit, or a connection that broke after
 *   at least one event, cut it short.
 * - A binary response is not returned: the result names its content type and
 *   size.
 * - A non-2xx response comes back as an error result that starts with
 *   `HTTP <status>:` and ends with the `x-brd-err-code` response header when
 *   the upstream sent one.
 */
export async function connectOpenApi(upstream: UpstreamConfig, keyValue: string): Promise<UpstreamClient> {
  /** The tools agents see: an argument that would set a reserved header is not offered. */
  const listedTools = (list: ResolvedOperation[]): Tool[] => {
    const tools: Tool[] = [];
    for (const operation of list) {
      const blocked = operation.headerParams.filter((param) => reservedHeader(param.name, upstream)).map((param) => param.arg);
      tools.push(withoutArguments(operation.tool, blocked));
    }
    return tools;
  };

  let operations = await loadOperations(upstream.specs, upstream.url);
  let byName = new Map(operations.map((operation) => [operation.tool.name, operation]));
  // Never let a redirect carry these to another origin: the key's header, the
  // headers the config fixes, and any Authorization the config supplies.
  const credentialHeaders = new Set([...Object.keys(upstream.headers), "authorization", "proxy-authorization"].map((name) => name.toLowerCase()));
  if (upstream.auth === "header") credentialHeaders.add(upstream.authName.toLowerCase());

  return {
    // A connection is reused while the key is unchanged, so this is where a
    // changed document is picked up: `loadOperations` serves its cache until
    // the spec TTL has passed.
    listTools: async () => {
      operations = await loadOperations(upstream.specs, upstream.url);
      byName = new Map(operations.map((operation) => [operation.tool.name, operation]));
      return { tools: listedTools(operations) };
    },
    close: async () => undefined,
    callTool: async ({ name, arguments: args = {} }): Promise<CallToolResult> => {
      const operation = byName.get(name);
      if (!operation) return errorText(`${upstream.name} has no operation named "${name}".`);

      let path = operation.path;
      for (const param of operation.pathParams) {
        const value = args[param.arg];
        if (value === undefined || value === null) return errorText(`Missing path parameter "${param.arg}".`);
        path = path.replace(`{${param.name}}`, encodeURIComponent(String(value)));
      }
      const url = new URL(operation.base + path);
      // The path is concatenated after the approved base, so one that starts
      // with `.` or `@` can rewrite the host part (`http://host` +
      // `.attacker.example/x`). A request, and the credentials attached to it,
      // may only go to the origin the operation's base resolved to.
      const baseOrigin = originOf(operation.base);
      if (url.origin !== baseOrigin || url.username || url.password) {
        return errorText(
          `Refusing to call "${name}": its URL resolves to ${url.origin}, not the operation's base origin ${baseOrigin ?? operation.base}. Only the host this operation was resolved to may receive the request.`
        );
      }
      for (const param of operation.queryParams) {
        const value = args[param.arg];
        if (value === undefined || value === null) {
          if (param.required && !(upstream.auth === "query" && param.name === upstream.authName)) {
            return errorText(`Missing required query parameter "${param.arg}".`);
          }
          continue;
        }
        for (const [wire, item] of queryPairs(param, value)) url.searchParams.append(wire, item);
      }

      const headers = new Headers({ Accept: "application/json", "User-Agent": APP_USER_AGENT });
      for (const param of operation.headerParams) {
        const value = args[param.arg];
        const reason = reservedHeader(param.name, upstream);
        if (value === undefined || value === null) {
          // A required header the gateway supplies itself (the key's header, or
          // one the config fixes) is not missing, and is never asked of the agent.
          if (param.required && !reason) return errorText(`Missing required header parameter "${param.arg}".`);
          continue;
        }
        if (reason) {
          return errorText(`Argument "${param.arg}" is refused: it would set the ${param.name} request header, and ${reason}. Leave it out.`);
        }
        try {
          headers.set(param.name, headerValue(value, param.explode));
        } catch {
          return errorText(`Argument "${param.arg}" is sent as a request header and its value is not valid in one (no line breaks or control characters).`);
        }
      }
      for (const [key, value] of Object.entries(upstream.headers)) headers.set(key, value);
      if (upstream.auth === "header" && keyValue) headers.set(upstream.authName, `${upstream.authPrefix}${keyValue}`);
      if (upstream.auth === "query" && keyValue) url.searchParams.set(upstream.authName, keyValue);

      let body: string | undefined;
      if (operation.hasBody) {
        const elsewhere = new Set([...operation.pathParams, ...operation.queryParams, ...operation.headerParams].map((param) => param.arg));
        // A lifted body is built from the call's non-parameter arguments; an
        // unlifted one is its own argument (`bodyArg`: `body`, unless a
        // parameter already took that name). For a lifted body the call cannot
        // say "absent" separately from "empty": a required body is then sent
        // as `{}` (or the supplied fields), and an optional one with no fields
        // supplied sends no body at all. An unlifted body the call omits is
        // refused when the document requires it, rather than sent incomplete.
        const entries = operation.bodyFields ? Object.entries(args).filter(([key]) => !elsewhere.has(key)) : undefined;
        const unlifted = operation.bodyArg === undefined ? undefined : args[operation.bodyArg];
        if (entries) {
          if (entries.length > 0 || operation.bodyRequired) {
            body = JSON.stringify(Object.fromEntries(entries));
            headers.set("Content-Type", "application/json");
          }
        } else if (unlifted === undefined || unlifted === null) {
          if (operation.bodyRequired) return errorText(`Missing required request body for "${name}".`);
        } else {
          body = JSON.stringify(unlifted);
          headers.set("Content-Type", "application/json");
        }
      }

      // The request limit covers the wait for a response and a plain body. A
      // stream is released from it and read under the stream limits instead.
      const sent = Date.now();
      const abort = new AbortController();
      const requestTimer = setTimeout(
        () => abort.abort(new DOMException(`no complete response within ${REQUEST_TIMEOUT_MS / 1000} s`, "TimeoutError")),
        REQUEST_TIMEOUT_MS
      );
      try {
        const response = await fetchFollowingRedirects(
          url,
          { method: operation.method.toUpperCase(), headers, body, signal: abort.signal },
          { headers: credentialHeaders, query: upstream.auth === "query" ? upstream.authName : undefined }
        );

        if (response.ok && response.body && mediaType(response) === "text/event-stream") {
          clearTimeout(requestTimer);
          const { events, cut, reason } = await readEventStream(response.body, sent + upstream.streamTimeoutMs, upstream.streamMaxBytes);
          const content: CallToolResult["content"] = [{ type: "text", text: JSON.stringify(events) }];
          if (cut) {
            const arrived =
              events.length === 0
                ? "No complete event arrived before that"
                : `The ${events.length} event${events.length === 1 ? "" : "s"} above arrived before that`;
            const notice =
              cut === "time"
                ? `the gateway reads a stream for at most ${upstream.streamTimeoutMs / 1000} s (stream_timeout). ${arrived}; the upstream had more to send.`
                : cut === "bytes"
                  ? `the gateway reads at most ${upstream.streamMaxBytes} bytes of a stream (stream_max_bytes). ${arrived}; the upstream had more to send.`
                  : `the connection broke before the upstream ended the stream (${reason}). ${arrived}; what the upstream sent after them, if anything, is lost.`;
            content.push({ type: "text", text: `Stream cut short: ${notice}` });
          }
          return { content };
        }

        const read = await readBody(response);
        const text = "text" in read ? read.text : binaryNotice(mediaType(response), read.binary);
        if (!response.ok) {
          const vendorCode = response.headers.get("x-brd-err-code");
          const suffix = vendorCode ? ` [x-brd-err-code: ${vendorCode.slice(0, 100)}]` : "";
          return errorText(`HTTP ${response.status}: ${text.slice(0, 4000)}${suffix}`);
        }
        return { content: [{ type: "text", text }] };
      } finally {
        clearTimeout(requestTimer);
      }
    },
  };
}
