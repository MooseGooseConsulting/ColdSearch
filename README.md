# ColdSearch

ColdSearch is moving to one internally hosted MCP service for search,
extraction, and research tools. Configure provider credentials and tools on
the server. Point each agent harness at the same authenticated HTTP `/mcp`
endpoint.

The target deployment serves approved versions of provider tools and skills.
ColdSearch runs pinned vendor MCP implementations on our infrastructure where
available and makes direct API calls for other supported operations. Upstream
discovery runs separately so provider edits can be reviewed before they reach
agents.

## Gateway draft

This branch contains the first gateway implementation. It can serve one
endpoint to multiple harnesses and already accepts a local OpenAPI specification.
The pinning and upstream-change workflow is planned. The current prototype can
also forward to hosted MCP servers and read mutable specifications from remote
URLs. Those paths are migration work before internal rollout.

See the [gateway guide](docs/components/gateway.md) for an API-only trial,
the provider update workflow, and the rollout criteria.

## Existing CLI

The CLI remains available during the transition. The `usearch` alias is still
supported. The tables and batch examples below describe these existing paths.
See the [CLI configuration reference](docs/CONFIGURATION.md) for setup and
[provider coverage](docs/PROVIDERS.md) for the current CLI matrix.

## Current Capabilities

| Capability | Implemented Providers | Selection |
|------------|-------------------|-----------|
| `search` | SearXNG, Tavily, Exa, Brave, Serper | Manual random pool |
| `extract` | Tavily, Exa, Jina, Firecrawl | Manual random pool |
| `crawl` | Tavily, Firecrawl, Exa | Manual random pool |

Random routing normally uses one provider. If its account credits/quota are
exhausted, search/extract/crawl try the remaining eligible pool in order until
one succeeds. Recovery retains failed attempts in usage logs and execution
history; it does not remove providers or change config. An explicit single
provider has no alternative to recover through. See
[quota recovery](docs/CONFIGURATION.md#quota-recovery).

## Provider Overlap

The core architectural truth is provider overlap, not just three coarse commands.

- Tavily, Exa, Brave, Serper, and SearXNG overlap heavily on search.
- Tavily, Exa, Jina, and Firecrawl overlap on content extraction.
- Tavily and Firecrawl overlap on site discovery and crawl-like workflows.
- Several providers expose richer surfaces than ColdSearch currently implements.

The authoritative comparison lives in:

- `docs/PROVIDERS.md` — capability + tool matrix and per-provider coverage

## SearXNG

SearXNG is treated as a self-hosted or operator-managed provider.

- ColdSearch supports SearXNG via an explicit `baseUrl` provider option or `SEARXNG_BASE_URL`.
- The product code does not assume `localhost`.
- Optional self-hosting assets may exist in the repo, but they are infrastructure aids for another machine, not the default local workflow for this laptop.

Example config:

```toml
[providers.searxng]
[providers.searxng.keyPool]
keys = []

[providers.searxng.options]
baseUrl = "https://search.example.internal"
```


## Key pools

With several accounts per provider, keep each account's key as its own Doppler
secret and make the one name every tool reads a reference to one of them.
`coldsearch keys` shows what each account has left and re-points that name.

```bash
coldsearch keys status                       # remaining, limit and period end per account
coldsearch keys rotate firecrawl --dry-run   # say which account it would move to, and why
coldsearch keys rotate firecrawl             # move
```

See [the keys component doc](docs/components/keys.md) for configuration.

## Batch runs

`coldsearch batch` is a resumable JSONL runner for `search`, `extract`, `crawl`,
and provider-tool records. Each item executes through the same backend/tool
substrate as the standalone command — same routing, cache, and execution
history — so batch adds no second history model. The output JSONL is batch's
own append-only artifact.

```bash
coldsearch batch --input queries.jsonl --output results.jsonl --concurrency 4
coldsearch batch --input queries.jsonl --output results.jsonl --concurrency 4 --retry-errors
coldsearch batch --input queries.jsonl --output results.jsonl --dry-run --json
```

Input: one JSON object per line. Exactly one of `capability` | `tool` per
record; `id` is the stable resume key.

```jsonl
{"id":"node-lts","capability":"search","query":"current node lts version","limit":5}
{"id":"recent-content","capability":"search","intent":"content-backed-retrieval","query":"current node lts version","commonOptions":{"timeRange":"day"}}
{"id":"example-extract","capability":"extract","url":"https://example.com"}
{"id":"example-crawl","capability":"crawl","url":"https://example.com","limit":10}
{"id":"tavily-answer","tool":"tavily.answer","input":{"query":"current node lts version"}}
```

Optional capability-record fields include `intent`, `commonOptions`, `limit`,
`providers`, `singleProvider`, and `noCache`. `commonOptions` accepts `limit`,
`includeDomains`, `excludeDomains`, `timeRange`, and `includeContent`; intents
must match the record's capability.

Resume is keyed on `id` only: if you change an item's input, give it a new
`id` or it will be skipped as already-succeeded. Batch items are configured
per-record; the global `--limit`, `--providers`, `--no-cache`, and
`--freshness` flags do not apply to `batch`.

Output: one JSON object per processed record, appended in completion order.
Successful records have `status:"success"` and `error:null`; failed records
have `status:"error"` and `result:null`. Reruns resume by `id`: existing
successes are skipped, existing errors are retried only with `--retry-errors`,
and duplicate/conflict records (repeated `id` with different input) are emitted
as visible error records that are never retried.

## Development

```bash
npm install
npm run build
npm test
```

## Documentation

- `docs/NORTH_STAR.md` - Product direction and goals (authority)
- `docs/architecture.md` - Technical shape, status labels, invariants
- `docs/PROVIDERS.md` - Current CLI capability and provider-tool coverage
- `docs/CONFIGURATION.md` - Existing CLI configuration and precedence
- `docs/reviews/2026-07-16-project-review-and-bright-data.md` - Dated project, GitHub, memory, and Bright Data review
- `docs/reviews/2026-10-11-provider-contract-audit.md` - Dated native-contract audit of all 8 providers for issue #79 (evidence snapshot)
- `docs/reviews/2026-10-12-live-probe-ledger.md` - Bounded keyless live probes of provider APIs (what is live-verified vs blocked)
- `docs/follow-ups/` - Draft follow-up issue designs from the #79 alignment set (not yet filed)
- `plans/2026-06-22-remaining-implementation-master-plan.md` - Historical CLI implementation sequence (reference)
- `docs/contributing/testing.md` - What to test (and what not to duplicate)

Dated reviews are evidence snapshots. They do not override the North Star,
architecture, provider matrix, code, or current GitHub state.

## Gateway roadmap

1. Pin a small initial set of provider tools and skills, and report upstream
   changes before promoting updates.
2. Validate a shared internal deployment, including dispatch to direct provider
   APIs or locally run MCP implementations and readback of the call ledger.
3. Migrate or explicitly retire each existing CLI workflow. Move superseded
   instructions out of the active documentation as those decisions land.
4. Use the gateway's call history for search threads and prevention of
   avoidable repeat searches.

## Existing CLI agent mode

Agent synthesis defaults to Isoquant GLM 5.3 Flash at medium reasoning. Inject
`ISOQUANT_API_KEY` with Doppler, or configure `[agent.llm] key_ref` to the actual
`doppler:SECRET_NAME`. Routine live LLM tests use OpenRouter's `openrouter/free`.
See [configuration](docs/CONFIGURATION.md#isoquant-production-and-free-router-testing)
for the deployed config migration, CLI overrides and CI credential options.
