# ColdSearch provider catalog

The hosted ColdSearch service gives agents one place to find and use provider
tools. The first provider set is **Parallel, Firecrawl, Exa, Tavily, and Bright
Data**. The goal is coverage of each provider's full tool surface. Tool
selection determines what people and agents see first for a task.

## 1. Scope and cutover

- **1.1** ColdSearch runs as one internal MCP service. Each harness connects to
  it and the service owns provider credentials, tool configuration, and call
  history.
- **1.2** Archiving the existing CLI is operational work. Tag the legacy
  revision on `main` and preserve the default branch and needed workflow
  triggers. [PR #115](https://github.com/MooseGooseConsulting/ColdSearch/pull/115)
  is the foundation for the clean active tree and its gateway docs.

## 2. Coverage for the first five providers

- **2.1 Parallel.** Catalog Search, Extract, Task and task groups, FindAll,
  Monitor, Responses, Decisions, and vertical searches. Track its hosted
  MCP variants as discovery sources.
- **2.2 Firecrawl.** Catalog Search, Scrape and batch scrape, Map, Crawl,
  Extract, Parse, Agent, Monitor, browser interaction, and its Developer,
  government, and research indexes. Record which operations come from its
  API, MCP toolkit, or a separate product surface.
- **2.3 Exa.** Catalog Search, Contents, Answer, Agent runs, Batch, Websets
  and enrichment, and Monitors. Track the administrative API, MCP toolset,
  and the separate code-context work as distinct entries.
- **2.4 Tavily.** Catalog Search, Extract, Map, Crawl, Research and result
  polling, and usage and key operations. Track the API and MCP toolsets
  separately.
- **2.5 Bright Data.** Catalog SERP, Web Unlocker, Scraping Browser,
  Scraper Studio, structured scrapers and datasets, asynchronous job
  lifecycle, and account and zone operations. Bright Data is part of the
  first provider set.
- **2.6** Maintain exact operations and tool names in the catalog data.
  The [offered-tool inventory from #122](https://github.com/MooseGooseConsulting/ColdSearch/blob/7ea330a63ed48587253aef3c4e948a94e0a843eb/test/fixtures/gateway/offered-tools.json)
  is a starting point. Confirm coverage by provider and variant as tools are
  wired. Track operations that still need an API, runnable package, account
  permission, or proof.
- **2.7** Give every provider variant and shipped skill its own entry. A
  provider may offer several MCP servers or plugins, different API
  surfaces, and multiple skills. Retain the original distinction even when
  two offerings overlap.

## 3. How other catalogs work

- **3.1 Native MCP listing.** `tools/list` returns tool metadata including
  descriptions and input schemas and supports paging. `tools/call` invokes
  a named tool with arguments. This gives ColdSearch the standard direct
  tool path. [MCP tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
- **3.2 GitHub MCP Server.** The operator can enable named toolsets, explicitly
  select individual tool IDs, or enable the full set. This is a model for
  configuring what a harness sees.
  [GitHub MCP toolsets](https://github.com/github/github-mcp-server#specifying-toolsets)
- **3.3 Composio.** It gives agents a small discovery and execution surface.
  Its search finds tools within an allowed set, its schema tool (or search
  result) supplies exact inputs, and an execution tool runs them. This is
  a model for searching a broad catalog on demand.
  [Composio meta tools](https://docs.composio.dev/toolkits/meta-tools)

## 4. How ColdSearch could select and expose tools

- **4.1 One inventory.** Give each tool a stable provider-scoped name and
  record its original name, variant, purpose, full input schema, and
  serving path. Record its availability and related skills. Start with
  simple capability tags such as search, extract, map, crawl, research,
  monitor, browser, enrichment, and administration. Use those tags to find
  tools across providers and keep the native descriptions and arguments.
- **4.2 Two ways to select.** Operators can enable full provider toolsets,
  select capability groups, or choose exact tool names. Agents can look up
  an exact name or search by task, provider, and capability. A starter
  group can keep common tools visible while the wider enabled set remains
  discoverable. Try named groups and exact names before adding any ranking
  system beyond simple matches.
- **4.3 Two ways to call.** Direct MCP clients use the tool definitions
  served by `tools/list`. A harness that can benefit from a smaller initial
  menu can use the draft's `coldsearch_find_tools`,
  `coldsearch_describe_tool`, and `coldsearch_call_tool`. Return the full
  tool definition when an agent selects it, and validate arguments at
  dispatch. Test both paths against the same enabled tool set. The gateway
  also exposes `coldsearch_status` and `coldsearch_read_skill`.
- **4.4 Example.** An agent asks for tools that list URLs from a known site.
  Discovery should find Firecrawl `mapUrls` and Tavily `map`, show what each
  takes and returns, and let the agent deliberately pick one. The full
  Firecrawl and Tavily toolsets remain available to a caller who enabled
  them.
- **4.5 Open choices.** What are the useful ready-made groups? Does
  discovery return enough detail to call a tool immediately, or should it
  show a few choices first? Which listings and selection flows work well
  in the harnesses we actually use? Try those cases before choosing defaults.

## 5. Keeping the catalog current

- **5.1** Import the vendor material we need. Use a published MCP
  implementation on our infrastructure where available, or implement
  operations against provider APIs. Hosted vendor MCP counts as a source
  for discovery and contract checks.
- **5.2** Automate fetching or capturing the server offerings and their
  skills. Show when tool descriptions, schemas, defaults, expected
  configuration, or skill instructions change. Record the version or
  digest so we know what changed and what the service is using.
- **5.3** Start with a readable change report and an explicit refresh of
  the served catalog. Expand the workflow once the team has seen where
  the actual update and review effort is.

## 6. Stretch work

- **6.1 Search rounds and threads.** Group related calls by investigation
  and retain the arguments, results, and sources people have already seen.
  This supports work that spans providers, agents, or sessions.
- **6.2 Near-duplicate calls.** Start with exact argument matches and
  source overlap in recorded calls. Then evaluate whether two differently
  worded requests seek the same evidence under the same constraints.
  A provider or site filter change can add independent evidence or simply
  repeat the previous search. Test both cases, along with retries and checks
  for newer information.
- **6.3 Decide how to intervene after measuring.** Run the repeated-call
  example from [#91](https://github.com/MooseGooseConsulting/ColdSearch/issues/91)
  alongside valuable follow-ups. Compare suggestions to reuse prior
  evidence, warnings, and requiring a reason to repeat a call. Measure
  redundant calls avoided and useful evidence missed before choosing.
- **6.4** Evaluate a dedicated search agent or model, dashboards, and native
  fetching or crawling as separate extensions once the gateway and catalog
  are working.

## 7. Suggested work order

- **7.1** Inventory the five providers, their variants, and their skills.
  Provider-by-provider inventory can run in parallel once the catalog entry
  format is clear.
- **7.2** Agree on the catalog behavior and try direct listing, named
  groups, and on-demand discovery with real tools from Parallel and
  Firecrawl. These are early examples for validating the shared design.
- **7.3** Finish the gateway paths for all five providers, verify the tool
  coverage, and add the upstream change report.
- **7.4** Cut over the internal deployment and active docs on `main`, with
  the legacy tree available at its archive tag.
- **7.5** Use the gateway records to evaluate the stretch goals.
