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
instead of relying on a preset's remote specification. Put the file at the
configured path before starting the service.

```toml
[gateway]
mode = "lazy"
# skills_dir = "<directory of approved skills>"

[gateway.upstreams.exa]
spec = "/etc/coldsearch/providers/exa/openapi.yaml"
keys = ["doppler:EXA_API_KEY"]
include = ["search"]
```

Set `COLDSEARCH_GATEWAY_TOKEN` in the service environment and start
`coldsearch mcp --config /etc/coldsearch/config.toml --http --port 8787`.
HTTP binds to `127.0.0.1` unless configured otherwise. Expose it through an
authenticated internal HTTPS endpoint, or bind to the intended private
interface with `--host`. Clients use the gateway URL and bearer token.
`GET /healthz` answers without a token. Stdio remains available for local
development. Tokenless loopback access validates the Host and Origin headers
with the SDK's localhost guards.

A gateway-only config needs no `[capabilities]` or `[providers]` sections.
See the [CLI configuration reference](../CONFIGURATION.md) for the existing
standalone commands.

## Tool discovery

See the [provider catalog design](provider-catalog.md) for launch coverage
and the proposed selection and exposure model. This section describes what
the current gateway draft serves.

Provider tools are named `<upstream>__<tool>`. A tool hidden by `include` or
`exclude` is neither listed nor callable. In `all` mode, clients see the
enabled tool definitions. In `lazy` mode, they can use `coldsearch_find_tools`,
`coldsearch_describe_tool`, and `coldsearch_call_tool` to discover and call
them on demand. Both modes also expose `coldsearch_status` and
`coldsearch_read_skill`.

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

## Keys

Each upstream's `keys` list is the drain order. The first key not currently
skipped is used. When a call fails because the account is out of credit or the
key is rejected, the gateway marks that key skipped for `exhausted_cooldown`,
retries the same call on the next key, and records both attempts. Skipped keys
are saved in the state file, so a restart does not go back to an empty key.
When every key is skipped the call is still attempted, soonest-to-return key
first, and the agent gets one error naming the upstream if all fail.

Out-of-credit is recognized from the providers' documented signals: HTTP 402,
Tavily's 432, and their error codes. An `openapi` upstream returns a non-2xx
response as an error that starts with the status code. MCP responses can
also carry quota failures in a structured error object. A rate-limit error
(429) is passed back to the agent and does not skip a key.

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
with `[redacted]` in `args` and `error`. `error_class` is `quota`, `auth` or
`upstream`. `cost` holds `usd` or `credits` when the provider reports one in
the response. In live runs Exa's API did (`costDollars`) and Firecrawl's did on
scrape and search (`creditsUsed`). Parallel's and Tavily's search responses
carried none, so calls to those are counted but not priced.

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
