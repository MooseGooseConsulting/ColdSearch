# MCP gateway

`coldsearch mcp` is intended to run once on the internal network. Agents
connect to its authenticated HTTP `/mcp` endpoint. The gateway serves approved
tools and skills and owns credentials, tool configuration, and the call
ledger. Providers still perform the searches and return their native results.


## Target serving paths

| What the provider publishes | How ColdSearch serves it |
|------------------------------|--------------------------|
| Runnable MCP server | Run an approved version on our infrastructure and connect the gateway to that deployment. |
| API specification or documented HTTP operations | Use a pinned local specification or a local adapter and call the provider's HTTP API directly. |
| Hosted-only MCP | Capture its tool contract for review. Implement selected operations against a supported provider API where possible. Operations without a usable API remain unavailable until there is a locally controlled implementation. |
| One or more skills | Review and serve an approved version of each selected skill, including the files it needs. |

Track tool and skill artifacts by provider and variant. One provider may
publish several overlapping MCP servers, API surfaces, or skills.

The presets added after that first run, and every preset's
[default tool list](#default-tool-lists), come from the vendors' published
documents and documentation. The tool lists were matched against the
operation names those documents produce; no operation was called with a key.
`docs/PROVIDERS.md` ("Gateway upstreams") has the table per preset.

## Two kinds of upstream

| Kind | Tools come from | Use for |
|------|-----------------|---------|
| `openapi` | OpenAPI documents, the vendor's own or one shipped in `specs/`: one tool per operation, with every path, query, header and body parameter | Vendors with an HTTP API. `exa`, `exaadmin`, `firecrawl`, `parallel`, `tavily`, `tavilykeys`, `brightdata`, `tinyfishapi`, `tinyfishanswer`, `context`, `jina`, `kagi`, `serper`, `brave`, `braveanswers`, `searxng` |
| `mcp` | The vendor's hosted MCP server, passed through unchanged | Tools only the hosted server has. `examcp`, `firecrawlmcp`, `parallelmcp`, `tavilymcp`, `brightdatamcp`, `tinyfish`, `contextmcp`, `jinamcp` |

`openapi` is the default where it exists because hosted MCP servers expose a
small part of the API. Exa's lists 3 tools and its search takes 3 parameters;
its API document has 64 operations and its search takes 23. The hosted MCP
servers stay reachable under the `<name>mcp` presets, and both kinds can be
configured side by side. TinyFish is the exception: its hosted server is the
main upstream (`tinyfish`), and `tinyfishapi` adds the REST operations that
server has no tool for.

`brightdata` and `context` named the hosted MCP servers in the first version.
They now name the REST APIs, with the same key: Bright Data's hosted server is
`brightdatamcp` and Context.dev's is `contextmcp`. A block under the old name
keeps working and gets the REST tools, whose names differ (`unlockUrl`, not
`search_engine`).

The connector behaviour under [OpenAPI upstreams](#openapi-upstreams), the
argument pins, and the Tavily 433, Serper, Brave, TinyFish and Bright Data
signals under [Keys](#keys) are covered by tests against local servers. They
have not been run against the vendors.

## Provider update workflow

Collect the tooling and skill material from each provider. Compare a new
version with what the gateway serves and report changes to tools,
arguments, configuration, or instructions. Evaluate the changes before
refreshing the served catalog. See the
[provider catalog design](provider-catalog.md#5-keeping-the-catalog-current)
for how variants and their updates are tracked.

## Draft deployment

The current draft implements the shared endpoint on the TypeScript SDK v2,
API and MCP connector paths, key handling, call records, and local skill files.
HTTP serves the July 2026 protocol and older clients through the SDK's
stateless fallback. Stdio uses the SDK's per-connection negotiation.
The provider MCP connector still uses the 2025 wire protocol while those
providers are being verified. Pinning, automated
change reports, and enforcing the approved runtime paths are planned. The
prototype can still forward calls to vendor-hosted MCP servers and refresh
tool lists or specifications from remote URLs.

For a trial of the intended API path, supply a local reviewed OpenAPI file
instead of relying on a preset's remote specification. The example below
also shows draft remote presets so their configuration can be reviewed.

### See what a config offers

```bash
coldsearch mcp --config ~/.config/coldsearch/config.toml --list-tools
coldsearch mcp --list-tools --json
```

Prints, for each upstream, how many tools the provider offers, how many the
config exposes, the exposed names, how many are hidden for each reason, and
which tools have pinned arguments. Then it exits. It reads tool lists only and
calls no tool: an `openapi` upstream is listed from its documents without
resolving a key, and an `mcp` upstream by connecting with the first key that
works and asking for its list. An upstream that cannot be read is reported
with the reason and does not stop the others.

```
tavily (openapi, https://docs.tavily.com/documentation/api-reference/openapi.json)
  offered 10, exposed 6, hidden 4
  exposed: search, extract, crawl, map, createResearch, getResearch
  hidden: account 3, feedback 1
  pinned: createResearch, search, extract, crawl, map, getResearch
```

`--json` gives the same as a list of objects with `upstream`, `kind`,
`source`, `curation`, `offered`, `exposed`, `hidden` (each tool with its
reason), `pinned` and, when the list could not be read, `error`.

## Configure it


```toml
[gateway]
mode = "lazy"
# skills_dir = "<directory of approved skills>"

[gateway.upstreams.firecrawl]
keys = ["doppler:FIRECRAWL_API_KEY"]

[gateway.upstreams.parallel]
keys = ["doppler:PARALLEL_API_KEY"]

# A preset already hides what an agent should not hold and pins expensive
# defaults; see "Default tool lists". A block's own list replaces the
# preset's. `*` is a wildcard; `include`, when set, hides everything it does
# not match.
[gateway.upstreams.tinyfish]
keys = ["doppler:TINY_FISH_API_KEY"]
exclude = ["top_up_wallet", "delete_*", "*monitor*", "*_profile*"]

# Fix arguments for tools whose own defaults are expensive; see "Argument pins".
# A block's pin table replaces the preset's whole table, so repeat what you keep.
[gateway.upstreams.exa]
keys = ["doppler:EXA_API_KEY", "doppler:EXA_API_KEY_2"]
pin = { "createAgentRun" = { default = { effort = "minimal" }, max = { "budget.maxCostDollars" = 1 } } }

# A self-hosted SearXNG: the preset has everything but the address.
[gateway.upstreams.searxng]
url = "http://localhost:8080"

# A remote document cannot direct a credential to a different origin.
# Use reviewed local documents when operations need different hosts.
[gateway.upstreams.example]
kind = "openapi"
url = "https://agent.example.com"
spec = ["https://agent.example.com/openapi/main", "https://agent.example.com/openapi/search"]
auth_name = "X-API-Key"
auth_prefix = ""
keys = ["env:EXAMPLE_API_KEY"]
# stream_timeout = "5m"           # longest an event-stream response is read
# stream_max_bytes = 4194304      # most bytes of one that are read

# An upstream without a preset needs its connection details.
[gateway.upstreams.internal]
url = "https://mcp.example.internal/mcp"
auth = "header"                   # "header", "query" or "none"
auth_name = "Authorization"
auth_prefix = "Bearer "
keys = ["env:INTERNAL_MCP_KEY"]
```

Preset blocks need only `keys` (`searxng`, which is keyless, needs only
`url`). Any other name needs `url`, plus `kind = "openapi"` and `spec` (a URL
or file path, or a list of them) for an API-document upstream. A spec written
`package:<path>` names a file shipped with ColdSearch, such as
`package:specs/brave.yaml`, and is found wherever the process was started.
Key references use
the same `doppler:` and `env:` forms as provider key pools
(`docs/KEY_MANAGEMENT.md`). A gateway-only config needs no `[capabilities]`
or `[providers]` sections.

Set `COLDSEARCH_GATEWAY_TOKEN` in the service environment and start
`coldsearch mcp --config /etc/coldsearch/config.toml --http --port 8787`.
HTTP binds to `127.0.0.1` unless configured otherwise. Expose it through an
authenticated internal HTTPS endpoint, or bind to the intended private
interface with `--host`. Clients use the gateway URL and bearer token.
`GET /healthz` answers without a token. Stdio remains available for local
development. Tokenless loopback access validates the Host and Origin headers
with the SDK's localhost guards.

See the [CLI configuration reference](../CONFIGURATION.md) for the existing
standalone commands.


## Tool discovery

See the [provider catalog design](provider-catalog.md) for launch coverage
and the proposed selection and exposure model. This section describes what
the current gateway draft serves.

Provider tools are named `<upstream>__<tool>`. OpenAPI tools use the
operation ID or a method-and-path name. Header parameters and JSON body
fields appear as arguments when supported. The draft reads GET, POST, PUT,
PATCH, DELETE, HEAD, and OPTIONS operations. A remote OpenAPI specification
or hosted MCP tool list can still change the runtime catalog; the approved
artifact workflow above is planned.

A tool hidden by `include` or `exclude` is neither listed nor callable. In
`all` mode, clients see the enabled tool definitions. In `lazy` mode, they can
use `coldsearch_find_tools`, `coldsearch_describe_tool`, and
`coldsearch_call_tool` to discover and call them on demand. Both modes also
expose `coldsearch_status` and `coldsearch_read_skill`.

The target catalog defines the tools and skills that clients see. An imported
provider tool can be hidden or published with a ColdSearch-owned description
and schema. Changes to arguments or behavior require a reviewed adapter that
implements the published contract. Provider skills are inputs to that review.
ColdSearch can replace them with its own instructions. A harness plugin can
bundle the endpoint config and those instructions for installation.

## Rollout criteria

- Serve tool listings, skills, and sample calls for the initial provider
  set from approved artifacts, with vendor-hosted MCP and remote schema
  fetching disabled on the runtime path.
- Change an upstream contract and skill in a test. Verify the update job
  reports both changes while the deployed catalog and skills remain pinned.
- Connect multiple harnesses to the same authenticated endpoint. Verify that
  a provider call and its outcome can be traced through the gateway ledger.
- Record the fate of each in-use legacy entry point and update the active
  documentation before removing obsolete commands or components.

With the six upstreams of the first version and no tool lists, `all` mode
listed 245 tools whose schemas totalled about 680 KB. The default tool lists
cut that (`--list-tools` shows the count for a config), but a config with many
upstreams still lists over a hundred. That suits a client that defers tool
schemas until needed. For a client that loads every schema into context, use
`lazy`: it lists five gateway
tools (under 2 KB), and the agent finds an upstream tool by keyword, reads its
schema, then calls it by name. `--mode` overrides the config per process, so
one config can serve both kinds of client.


## OpenAPI upstreams

### Which host a call goes to

An operation's base URL is the first of these that exists:

1. a `servers` entry on the operation;
2. a `servers` entry on its path;
3. the document's own top-level `servers` entry, when the upstream lists more
   than one document;
4. the upstream's `url`.

With one document, the upstream's `url` outranks the document's server. That
is how a block points a published document at a regional or self-hosted base:
`url = "https://api.eu.example.com"` with the vendor's usual `spec`. With
several documents, a reviewed local document may name a different host. A
remote document's server must have the configured URL's origin, and a
document with no server of its own uses `url`. To send every document of a
list to one base, give each its own upstream.

A document fetched over the network may not choose the host that receives the
upstream's key. Its `servers` entries are used only when their origin —
scheme, host and port — is the one in `url`; any other is skipped and the
next rule applies. A local document is a file the operator supplied and
reviewed, so it may name another host. The key only ever goes to a host from
a local document or to the configured `url`.

The request URL is the operation's base with its path appended. When that
would leave the base's origin — a path without a leading slash can rewrite the
host, as `.attacker.example/x` does — the call is refused before the key is
attached.

A redirect is followed. One that leaves the origin the call started on
arrives without the upstream's key — in its header or query form — and
without the headers the config fixes. A redirect on the same origin keeps
them.

A preset that lists several documents (`firecrawl`, `parallel`, `brightdata`,
`tinyfishapi`) is the exception to rule 3. Its documents all name the preset's
own address, so a block that sets `url` and leaves `spec` alone moves all of
them: a document whose server is the preset's address follows the block's
`url`. `url = "http://localhost:3002/v2"` under `firecrawl` sends every
Firecrawl call, and the key, to the self-hosted instance and nowhere else. A
block that sets `spec` itself gets rule 3 as written.


Only the first entry of a `servers` list is read, and only when it is an
absolute `http` or `https` URL with no `{variable}` in it. Anything else is
skipped and the next rule applies.

When two documents declare the same method and path on the same base URL, the
first one listed is kept and the later one is dropped. The same path on two
hosts is two tools.

### Request bodies

A `requestBody` declared as `application/json` is sent as JSON, with its
properties lifted to top-level arguments where they do not collide with a
path, query or header argument. An operation whose body is any other media
type — `multipart/form-data` for an upload, a form post — is not offered as a
tool: the gateway does not encode those bodies, and a tool that sent none
could not succeed.

`requestBody.required` decides whether a call may leave the body out. An
optional body is sent only when the call supplies one of its arguments; a call
that supplies none sends no body at all. A required body is always sent: an
unlifted one is refused when the call omits it, and a lifted body is sent as
`{}` when the call supplies none of its fields.

A body that cannot be lifted — an array, or an object whose property name a
parameter already uses — is passed as the `body` argument. When a path, query
or header parameter already uses that name, the body argument becomes
`body_body` (`body_body_2` if that too is taken), so the two values are
supplied independently and each goes to its own place on the request.

### Query parameters

A query argument is encoded in the style the document declares. The default is
`form` with `explode: true`: an array repeats the parameter
(`tag=a&tag=b`), and an object spreads its properties into separate parameters
(`role=admin&plan=pro`). `explode: false` joins the parts with commas
(`ids=1,2`), `deepObject` brackets each property of an object
(`filters[authority]=example.com`), and `spaceDelimited` and `pipeDelimited`
join an array with a space or a pipe.

A query parameter the document marks `required` is refused when the call
leaves it out, rather than sent as an incomplete request.

### Header parameters

A parameter the document declares `in: header` is a tool argument, sent as
that request header when the agent supplies it. This is how a request id or
idempotency key (`x-request-id`, `x-idempotency-key`), a per-call beta opt-in,
or `Last-Event-ID` reaches the API. An `Accept` the agent supplies replaces
the gateway's `application/json`. An array or object argument is sent in
OpenAPI's `simple` style: comma-separated, as `key=value` pairs when the
parameter sets `explode: true`.

A parameter is identified by its name and location. When a header and a query
or path parameter share a name — a `version` query and a `version` header, for
example — the second becomes `<name>_header`, `<name>_query` or
`<name>_path`, so each value is sent only where it belongs.

A tool argument can never set:

- the header that carries the upstream's key (`auth_name`), or
  `Authorization` and `Proxy-Authorization` in any case;
- a header the block's `headers` table fixes;
- `Content-Type`, `Content-Length`, `Host`, `Connection` or
  `Transfer-Encoding`, which the gateway writes itself.

Such a parameter is left out of the tool's schema, and a call that supplies it
anyway is refused with an error naming the argument, before any request is
made. A header value with a line break or control character is refused the
same way.

A header parameter the document marks `required` is refused when the call
leaves it out, unless the gateway itself supplies that header: the key's
header and the headers the config fixes are never asked of the agent.

### Streaming responses

A response with content type `text/event-stream` is read until the upstream
closes it and returned as one JSON array:

```json
[{"event":"progress","data":{"step":1},"id":"7"},{"event":"message","data":"[DONE]"}]
```

`event` is `message` when the stream names none. `data` is parsed as JSON when
it parses and is otherwise the text, or `null` for an event with no data.
`id` is present only when the upstream sent one, so a caller can resume with
`Last-Event-ID` where the API accepts it. Comments and keep-alives are
dropped.

Two per-upstream limits bound the read: `stream_timeout` (default `5m`,
counted from when the request was sent) and `stream_max_bytes` (default
4194304). When either is reached the gateway stops reading, returns the
complete events it has, and adds a second text item that starts
`Stream cut short:` and names the limit. That result is not an error. An
event still arriving at that moment is left out.

A connection that breaks partway through a stream is handled the same way
once at least one complete event has arrived: those events are returned, and
the `Stream cut short:` item says the connection broke and gives the
transport's message. The events are what the agent has to go on to poll or
resume the run, so they are not thrown away. A stream that breaks before its
first complete event is an ordinary failed call.

This applies to whatever answers with an event stream: an events endpoint, or
an operation called with `stream: true`. The gateway does not ask for a stream
itself.

### Binary responses

A response that is not text (a screenshot, a PDF, a compressed download) is
not returned. The result is one line of text naming the content type and the
size in bytes and saying the gateway does not pass binary bodies through; the
bytes reach neither the agent nor the payload file. A body declared as an
image, audio, video, font, PDF, zip or gzip is treated this way without being
kept in memory. A body with a generic or missing content type is returned as
text when it is valid UTF-8 and described as binary when it is not.

## Default tool lists

A preset carries more than connection details. It also says which of the
provider's tools an agent gets and which arguments are pinned, so a block that
names an upstream and its keys is safe to hand to an agent as it stands. The
lists live in `src/gateway/profiles.ts`; `docs/PROVIDERS.md` ("Gateway
upstreams") shows what each preset offers, exposes and hides.

A preset hides a tool for one of these reasons:

| Reason | What it covers |
|--------|----------------|
| `credentials` | The response carries a key, a password or a signing secret |
| `destructive` | Deletes or clears something that cannot be brought back |
| `billing` | Moves money: a top-up, auto-recharge, payment methods |
| `account` | Manages or reports on the account, team, zones, keys, webhooks or policies, or lists every job of the team |
| `feedback` | Sends text to the vendor: feedback, a support assistant |
| `deprecated` | Deprecated, retired, or announced to stop working |
| `unusable` | Cannot work through the gateway: a file upload, a second credential, a plan the key lacks, a remote browser no call can drive |
| `schedule` | A standing schedule that spends until cancelled, and the tools that only read or change one |
| `spend` | One call can spend a large amount and no pin can bound it |
| `duplicate` | A second form of an operation the same upstream offers |
| `housekeeping` | Service plumbing with nothing in it for an agent |

Cancelling or closing something the agent itself started (a crawl, a run, a
browser session) is never hidden. A preset written as an allowlist
(`brightdata`, `firecrawlmcp` and others) hides everything its
`include` list does not name; `--list-tools` reports those as `not-included`.

A preset hides by name. A tool the vendor adds later is offered unless the
preset is an allowlist, so check `--list-tools` after a vendor release.

### Changing a preset's lists

```toml
# Replace the preset's hidden tools with your own list.
[gateway.upstreams.tavily]
keys = ["doppler:TAVILY_API_KEY"]
exclude = ["post_org_usage"]

# See everything the provider offers.
[gateway.upstreams.firecrawl]
keys = ["doppler:FIRECRAWL_API_KEY"]
curation = "none"
```

- `include`, `exclude` and `pin` in a block each **replace** the preset's
  value for that one setting. They are not merged with it. A block that sets
  `exclude` drops every tool the preset hid and hides only what it lists; the
  preset's `include` and `pin` stay in force because the block did not set
  them. `exclude = []` hides nothing, and `pin = {}` pins nothing.
- `curation = "none"` drops the preset's `include`, `exclude` and `pin`
  together. The block's own lists, if any, still apply. The default is
  `curation = "preset"`.
- Tools hidden for `credentials` are the exception. They stay hidden under a
  block's own lists and under `curation = "none"`, and a call to one is
  refused. `allow_credential_tools = true` lifts that for the block. The
  response of such a tool reaches the agent and the payload file, so a key or
  password it returns is then in both.
- The lists name the tools of the preset's own kind. A block that changes a
  preset's `kind` gets none of them.
- An upstream without a preset has no default lists; only the block's apply.

The tools hidden for `credentials` are:

| Preset | Tools | What the response carries |
|--------|-------|---------------------------|
| `exa` | `createMonitor`, `webhooks_create` | A webhook signing secret, returned once at creation |
| `exaadmin` | `list_api_keys`, `create_api_key`, `get_api_key`, `update_api_key`, `rotate_api_key`, `get_api_key_usage` | API key ids or secrets |
| `tavilykeys` | `post_generate_keys` | Newly minted API keys |
| `brightdata` | `listZonePasswords`, `getZone`, `addZonePassword`, `removeZonePassword` | Zone passwords, which are proxy credentials; `getZone` answers with the password beside the zone's plan, and the last two take one as an argument |
| `brightdata` | `getDatasetViewDeliverySettings` | The storage credentials a dataset view delivers with |
| `context` | `createMonitor`, `getMonitor`, `listMonitors`, `updateMonitor`, `rotateMonitorWebhookSecret` | A monitor's webhook signing secret, returned on every read made with full access |
| `context` | `submitBatch` | The batch's webhook secret, which only the submit returns |

The list was made on 2026-11-27 by scanning every success response in the
vendors' API documents for a key, password, token or secret field and reading
what the document says of each. A vendor that adds such a field later is not
caught until the list is made again. The hosted MCP servers publish no
response schemas, so the `mcp` presets could not be scanned. Firecrawl's
partner API, which mints keys, has no preset.

### Pinned defaults

| Preset | Tool | Pinned | Why |
|--------|------|--------|-----|
| `exa` | `createAgentRun` | `effort` defaults to `low`; `budget.maxCostDollars` defaults to 2 and is capped at 5 | The API default, `auto`, may spend $5 and `ultra` $20; a fixed effort has no cap on contact enrichment |
| `firecrawl` | `startAgent` | `maxCredits` defaults to 200, capped at 500 | The API default is 2,500 credits |
| `firecrawl` | `crawlUrls` | `limit` defaults to 50, capped at 1,000 | The API default is 10,000 pages at a credit each |
| `firecrawlmcp` | `people_company_search`, `people_company_enrich` | `max_credits` defaults to 100, capped at 200 | Vendor defaults are 1,000 credits and no cap |
| `firecrawlmcp` | `jobs_search` | `max_credits` defaults to 50, capped at 200 | Vendor default is 200 credits |
| `parallel` | `post_v1_search`, `post_v1_images_search`, `post_v1_places_search` | `mode` defaults to `fast` | The API default, `advanced`, costs five times as much |
| `parallel` | `post_v1_responses` | `reasoning.effort` defaults to `low` | The API default, `medium`, costs five times as much |
| `parallel` | `get_v1_tasks_runs_run_id_result` | `timeout` defaults to 240, capped at 280 | The API waits 600 s; the gateway gives a request 300 s |
| `tavily` | `createResearch`; `tavilymcp` `tavily_research` | `model` defaults to `mini` | `auto` may pick `pro`, up to 250 credits |
| `tavily` | `search`, `extract`, `crawl`, `map`, `getResearch` | `include_usage` defaults to `true` | Tavily reports a call's cost only when asked, and the ledger records it |
| `context` | `post_web_answers` | `mode` defaults to `fast` | The API default, `ultra`, is 100 credits; `fast` is 10 |
| `brightdata` | `triggerScrape` | `limit_per_input` defaults to 10, capped at 100; `limit_multiple_results` defaults to 100, capped at 1,000 | A discover method bills every record it returns and the API sets no limit of its own |
| `brightdata` | `listScrapers` | One of `dataset_id` and `domain` is required | The unfiltered catalogue is several megabytes |
| `searxng` | `search` | `format` defaults to `json` | Without it the instance answers with an HTML page |

The numbers are a starting point chosen from the vendors' price lists, not
measured. A `default` leaves an argument the agent supplied alone, so an agent
can still ask for Parallel's `advanced` mode or Tavily's `pro` model by
naming it. Only a `max` or a `require_one_of` binds. A Bright Data job that
collects more than 100 records needs `limit_multiple_results` named in the
call, up to the cap.

### Shipped documents

`specs/` holds the OpenAPI documents ColdSearch authors because the vendor
publishes none, or an incomplete one:

| File | Operations | Used by | Written from |
|------|------------|---------|--------------|
| `specs/serper.yaml` | 15, on three hosts | `serper` | The vendor's public web client; Serper publishes no reference |
| `specs/brave.yaml` | 16 | `brave`, `braveanswers` | Brave's reference pages; its one published document has 8 operations with reduced parameters |
| `specs/searxng.yaml` | 4, GET only | `searxng` | The SearXNG documentation and source |
| `specs/firecrawl-additions.yaml` | 6 | `firecrawl`, listed before the published document | Firecrawl's public source and documentation |
| `specs/parallel-suggest.yaml` | 2 | `parallel`, listed after the published document | Parallel's Ingest API page |

Each operation's description names the page it was written from, and says
"unverified against the live API" unless a request confirmed it. Only
Serper's keyless `locations` operation was confirmed. The Firecrawl additions
replace three published operations (the multipart `parseFile` with the JSON
`parseUploadedFile`, and fuller forms of
`interactWithScrapeBrowserSession` and `getHistoricalCreditUsage`) and add
`createParseUploadUrl`, `getAgentThread` and `getConcurrency`.

## Argument pins

`pin` on an upstream fixes arguments for the tools a pattern matches, before
the call is forwarded. It exists so a tool with an expensive default can be
offered safely. It works for both kinds of upstream.

```toml
[gateway.upstreams.exa]
keys = ["doppler:EXA_API_KEY"]

[gateway.upstreams.exa.pin]
"createAgentRun" = { default = { effort = "low" }, max = { "budget.maxCostDollars" = 1 } }
"search*" = { max = { numResults = 25 } }
```

- The key is a tool-name pattern, matched like `include` and `exclude`
  against the upstream's own tool name (without the `exa__` prefix).
- `default` fills an argument the agent left out. An argument the agent
  supplied, including `null`, is left alone.
- `max` lowers a numeric argument that is above it, and the result gains a
  line starting `Gateway note:` that names the argument, the value asked for
  and the value sent. A number given as a string is compared the same way. A
  `max` does not add an argument the agent left out; pair it with a `default`
  when the API's own default is the problem.
- A name with a dot reaches into a nested object: `"budget.maxCostDollars"`,
  or `"body.maxCredits"` for a tool whose JSON body is the single `body`
  argument. Quote such a name in TOML. A dotted `default` creates the
  enclosing object when it is missing. Lists are not searched.
- `require_one_of` lists arguments of which the call must supply at least
  one: `"listScrapers" = { require_one_of = ["dataset_id", "domain"] }`. A
  call that supplies none, after defaults are filled in, is refused before any
  request with an error naming them; `null`, a blank string (after trimming),
  an empty list and an empty object count as left out. It is for a tool whose
  answer without a filter is too large to return.
- When several patterns match one tool, all apply in the order written: the
  first `default` for an argument wins, the lowest `max` wins, and every
  `require_one_of` must be met.
- A capped argument that is neither a number nor a numeric string is refused
  before any call, because it cannot be compared with the cap. That includes
  `null`: the API would read it as "use your own default", which is what the
  cap is there to prevent. A call is refused the same way when an argument on
  the way to a dotted name is present but is not an object, such as
  `budget: null` or a list under a `"budget.maxCostDollars"` cap. The error
  names the argument; leaving it out is always accepted.

The ledger line and the payload file record the arguments as sent. A pin
table that is not shaped like this stops the gateway at start with an error
naming the upstream, the pattern and the setting.

## Keys

Each upstream's `keys` list is the drain order. The first key not currently
skipped is used. When a call fails because the account is out of credit or the
key is rejected, the gateway marks that key skipped for `exhausted_cooldown`,
retries the same call on the next key, and records both attempts. Skipped keys
are saved in the state file, so a restart does not go back to an empty key.
When every key is skipped the call is still attempted, soonest-to-return key
first, and the agent gets one error naming the upstream if all fail.

A failure the upstream reports for a call it received — a bad argument, a 404,
an error status it answered with — is returned to the agent as it stands: it
is the call's fault, not the key's, so another key is not tried. A connection
that cannot be established is not the call's fault either; the next key is
tried, and the failed connection is not held against the key.

Out-of-credit is recognized from the providers' documented signals:

| Signal | Provider |
|--------|----------|
| HTTP 402; `Payment Required`; `Insufficient credits` | Exa, Firecrawl, Parallel, Context.dev, TinyFish and others |
| `NO_MORE_CREDITS`, `API_KEY_BUDGET_EXCEEDED`, `TEAM_BUDGET_EXCEEDED` | Exa |
| HTTP 432 (plan or key limit) and 433 (pay-as-you-go limit) | Tavily |
| `Not enough credits`, sent with HTTP 400 | Serper |
| `free_allowance_exhausted`, sent with HTTP 429 | TinyFish |
| `Usage limit reached`, `out of free credits`, `not enough funds`, `client_10100` | Bright Data |

A rejected key is recognized from HTTP 401, wording such as `Unauthorized` or
`invalid api key`, and Brave's `SUBSCRIPTION_TOKEN_INVALID` (sent with HTTP
422).

An `openapi` upstream returns a non-2xx response as an error that starts
`HTTP <status>:`. Such an error is judged by that status; a number further
into the body is not read as a status, so `HTTP 404: run 402 not found` is an
ordinary error. Bright Data reports an exhausted account in a response header,
so when an error response carries `x-brd-err-code` the gateway appends it to
the error text as `[x-brd-err-code: client_10100]`. For `mcp` upstreams, whose
errors are free text, the status numbers are looked for anywhere in the text,
and a failure is also recognized in a small JSON object with a non-empty
`error` field returned as a successful result, which is how Tavily's MCP
server reports an exhausted plan. Any other successful result is never
examined, whatever numbers or words it contains. A 2xx response from an
`openapi` upstream is always a successful call: the status poll of a failed
run, with an `error` field that quotes the target site's `402`, is returned as
it is and the key stays in use.

A rate-limit error (HTTP 429, or rate-limit wording from an `mcp` upstream) is
passed back to the agent and does not skip a key. The one exception is a 429
that carries one of the phrases in the table: TinyFish answers 429 when a
key's daily Search or Fetch allowance is used up, and that key is skipped.
Tavily's 434 is a capacity error that clears on its own and does not skip a
key either.

Jina uses HTTP 402 for two things: an empty balance
(`InsufficientBalanceError`, application status 40203) and a feature above
the key's plan (`TierFeatureConstraintError`, 40202). The second is passed
back to the agent and does not skip a key, because every key on that plan
gets the same answer. Both shapes are from Jina's API document and have not
been seen in a live response.

A key reference is resolved again after the secret cache expires
(`COLDSEARCH_SECRET_CACHE_TTL`, default 5 minutes for `doppler:` references).
If its value changed, the next call reconnects with the new value, so swapping
a key in the secret store takes effect without restarting the gateway.

## Ledger

Choose the ledger, key-state file, and payload directory with `ledger`,
`state`, and `payload_dir` in `[gateway]`. Set `log_arguments = false` to
omit arguments from ledger entries or `log_payloads = false` to stop saving
request and response bodies.

One JSON line per attempt, in a file created with mode 0600:

```json
{"ts":"2026-11-27T08:35:21.757Z","session":"…","client":"claude-code/2.1","upstream":"tavily","tool":"tavily_search","key":"env:TAVILY_API_KEY","attempt":2,"ok":true,"duration_ms":1267,"args":"{\"query\":\"…\"}","result_bytes":4211}
```

`key` is the reference, never the value, and resolved key values are replaced
with `[redacted]` in `args` and `error`. The same replacement is made in every
tool result before it reaches the agent, so an upstream that echoes the key it
was sent (in an error message, a request URL or a dump of request headers)
does not hand it to the agent. A value shorter than six characters is not
replaced. `error_class` is `quota`, `auth` or
`upstream`. `cost` holds `usd`, `credits` or both when the provider reports
one in the response. The two units are recorded as given and never converted:

| Field in the response | Provider | Unit |
|-----------------------|----------|------|
| `costDollars.total` | Exa | `usd` |
| `_meta["parallel/usage"].cost_usd` | Parallel's MCP server | `usd` |
| `creditsUsed`, anywhere in the body | Firecrawl | `credits` |
| `data.creditsCost`, `data.metadata.provider.creditsCost` | Firecrawl, for an Alexandria execution and a provider-routed scrape | `credits` |
| `key_metadata.credits_consumed` | Context.dev | `credits` |
| `usage.credits` | Tavily, only when the call passes `include_usage: true` | `credits` |
| `credits` at the top level | Serper | `credits` |

`creditsUsed` is taken first; the others are read in the order shown, and
only at those places in a JSON body. A Firecrawl catalogue lookup lists a
`creditsCost` price for every capability, and those are not charges.

In live runs Exa's API reported `costDollars` and Firecrawl's reported
`creditsUsed` on scrape and search. Parallel's and Tavily's search responses
carried none, so calls to those are counted but not priced unless a Tavily
call asks for usage (a `pin` default for `include_usage` can add that to
every call). The other rows come from the vendors' documentation and have not
been seen in a live response.

Over HTTP, `session` groups provider attempts from the same request. Over
stdio, it identifies the connection. A legacy stateless HTTP request may omit
`client`. An investigation ID for grouping later calls is a separate field
to define with search threads.

### Full requests and responses

Each attempt's complete request and response is saved as its own file under
`payload_dir`, as `<day>/<time>-<upstream>-<id>.json` with mode 0600, and the
ledger line's `payload` field names it. Keeping bodies out of the ledger keeps
the ledger quick to scan; a crawl result can be megabytes. Key values are
redacted in these files too. Nothing prunes them yet.

## Skills

Every `skills/<name>/SKILL.md` with `name` and `description` frontmatter is
served three ways, so any client can reach it: the `coldsearch_read_skill`
tool, an MCP prompt, and an MCP resource at `skill://<name>`. Skill names and
descriptions are also sent in the server instructions at connect time.

## Limits

- An agent connected to a provider through an OAuth connector, or through the
  provider's own CLI, bypasses the gateway; those calls are not logged here.
- A long-running provider job (a crawl, a research agent run) started with one
  key cannot be polled after the gateway moves to another key.
- The gateway reads what a call cost when the provider says so. It does not
  ask providers how much allowance each account has left.
- An `openapi` tool sends a JSON body or none. An operation that takes a file
  upload or raw bytes cannot be called, and a binary response is described,
  not delivered.
- An event stream that is cut short is not resumed by the gateway. The agent
  can call again, with `Last-Event-ID` where the API takes it, or poll the
  run's status operation.
- A pin applies to arguments by name. It cannot change an argument inside a
  list, and a `max` does not stop an agent from leaving the argument out;
  pair it with a `default`, or use `require_one_of`.
- The gateway puts no size limit on a successful response that is not a
  stream. `require_one_of` keeps one known multi-megabyte answer from being
  asked for; any other large answer reaches the agent and the payload file
  whole.
- A pin cannot rule out one value of an argument. A tool whose price is set
  by a value the agent chooses (Parallel's `generator = "pro"`, a task
  group's run count) is hidden by its preset instead.
- A block's `url` moves a preset's documents only when they name the
  preset's own address (see
  [Which host a call goes to](#which-host-a-call-goes-to)). An operation or
  path with a `servers` entry of its own keeps that host whatever `url` says:
  Serper's scrape and location hosts, Jina's Reader and Search hosts.
- One upstream holds one operation per method, base URL and path. Firecrawl
  runs Alexandria capabilities through the same `POST /scrape` as a page
  scrape, so a second, Alexandria-shaped tool cannot sit beside
  `scrapeAndExtractFromUrl` in the `firecrawl` upstream; `firecrawlmcp`
  offers `alexandria_library_read` for that.
- Brave issues one key per plan. `brave` reaches the Search plan and
  `braveanswers` the Answers plan; the Autosuggest and Spellcheck operations
  are in `specs/brave.yaml` and need a block of their own with
  `spec = "package:specs/brave.yaml"`, that plan's key, and
  `include = ["suggest"]` or `["spellcheck"]`.
