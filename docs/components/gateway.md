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

1. A scheduled or manually triggered job downloads published releases, API
   specifications, and skills. For hosted-only MCPs, it captures discovery
   metadata such as `tools/list`. Store the source and version or digest of
   the candidate. Keep credentials out of the capture.
2. Compare the candidate with the approved version. Flag added or removed
   tools, changes to descriptions, schemas or defaults, changed endpoints,
   authentication and required configuration, and changes to skill text or
   referenced files. Show which enabled variants and operations changed.
3. Review the diff and validate affected calls against their pinned contract.
   Promote approved artifacts together and retain the previous versions for
   rollback. The job's discovery output cannot change what deployed agents
   can list or call until approval and deployment.

## Draft deployment

The current draft implements the shared endpoint, API and MCP connector
paths, key handling, call records, and local skill files. Pinning, automated
change reports, and enforcing the approved runtime paths are planned. The
prototype can still forward calls to vendor-hosted MCP servers and load tool
lists and specifications from remote URLs when it connects; it does not
reload a specification while an existing connection is reused.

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
development.

Key references use the same `doppler:` and `env:` forms as provider key pools
(`docs/KEY_MANAGEMENT.md`). Unlike a provider key pool, a gateway `keys` list
refuses a key written as a value.

A gateway-only config needs no `[capabilities]` or `[providers]` sections.
See the [CLI configuration reference](../CONFIGURATION.md) for the existing
standalone commands.

## Tool discovery

Provider tools are named `<upstream>__<tool>`. A tool hidden by `include` or
`exclude` is neither listed nor callable. In `all` mode, clients see the
enabled tool definitions. In `lazy` mode, they can use `coldsearch_find_tools`,
`coldsearch_describe_tool`, and `coldsearch_call_tool` to discover and call
them on demand. Both modes also expose `coldsearch_status` and
`coldsearch_read_skill`.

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
cooling is used. When a call fails because the account is out of credit or the
key is rejected, the gateway marks that key cooling for `exhausted_cooldown`
and retries the same call on the next key; the next call puts it behind every
key that is not cooling. Cooling keys are saved in the state file, so a
restart does not go back to an empty key. They are not withheld: once the keys
that are not cooling have failed with a quota or auth fault, the cooling keys
are tried soonest-to-return first, and the agent gets one error naming the
upstream if all fail.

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
payload files.

One JSON line per attempt, in a file created with mode 0600:

```json
{"ts":"2026-11-27T08:35:21.757Z","session":"…","client":"claude-code/2.1","upstream":"tavily","tool":"tavily_search","key":"env:TAVILY_API_KEY","attempt":2,"ok":true,"duration_ms":1267,"args":"{\"query\":\"…\"}","result_bytes":4211}
```

`key` is the reference, never the value, and resolved key values are replaced
with `[redacted]` in `args` and `error`, and in the result or error handed
back to the agent, whatever their length and in the percent-encoded forms a
URL can carry. A key short enough to occur inside ordinary words is replaced
there too, so unrelated text can come back as `[redacted]`. `error_class` is
`quota`, `auth` or
`upstream`. `cost` holds `usd` or `credits` when the provider reports one in
the response. In live runs Exa's API did (`costDollars`) and Firecrawl's did on
scrape and search (`creditsUsed`). Parallel's and Tavily's search responses
carried none, so calls to those are counted but not priced.

### Payload files

Each attempt's tool request (`name` and `arguments`) and its result — the
`CallToolResult`, or the thrown error — is saved as its own file under
`payload_dir`, as `<day>/<time>-<upstream>-<id>.json` with mode 0600, and the
ledger line's `payload` field names it. This is not a capture of the HTTP
exchange: the URL, method, status line, request and response headers and raw
response bytes are not recorded. An `openapi` upstream's non-2xx body is cut
to 4,000 characters and its status appears only as the `HTTP <status>:` prefix
of the error text. Keeping payloads out of the ledger keeps it quick to scan;
a crawl result can be megabytes. Key values are redacted in these files too.
Nothing prunes them yet.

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
- An OpenAPI operation's header and cookie parameters are not offered to the
  agent as tool arguments, and only an `application/json` request body is
  sent; an operation that requires either reaches the provider without it.
