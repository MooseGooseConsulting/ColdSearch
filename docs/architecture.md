---
title: Architecture
date: 2026-06-22
author: Patrick MacLyman
status: living
doc_type: architecture
---

# Architecture

## Architecture Thesis

Agents connect to a single internally hosted `coldsearch mcp` endpoint.
ColdSearch serves a pinned catalog and reviewed skills, holds provider
credentials, and writes a shared call ledger. At runtime it dispatches to an
approved local MCP deployment or uses a locally pinned contract to call the
provider's HTTP API. Discovery and update checks run separately from requests.

The draft implements the shared endpoint and ledger. It still has hosted-MCP
forwarding and remote specification refresh paths. The approved artifact
workflow and cutover criteria are described in the
[gateway guide](components/gateway.md#provider-update-workflow).

The existing CLI has normalized category views (`search`, `extract`, and
`crawl`) over heterogeneous provider tools. Its profiles describe native
parameters, common-view mappings, and routing predicates. This is an existing
execution surface during migration.

## Status Legend

- **Current** — implemented or directly reflected in the repo.
- **Planned** — decided direction, not fully implemented.
- **Candidate** — plausible option, not decided.
- **Deferred** — intentionally not being built now.

## System Shape

| Area | Status | Approach |
|------|--------|----------|
| Hosted MCP gateway | Current (draft) | `coldsearch mcp` serves authenticated HTTP MCP and records upstream attempts |
| Pinned provider tool and skill catalog | Planned | Approved local MCP versions, local API specifications or adapters, and pinned skill versions |
| Provider update checks | Planned | Download or capture upstream changes and surface a reviewable diff before rollout |
| Gateway search threads | Planned | Record prior calls and results by investigation for lookup and repeat detection |
| CLI entrypoint | Current (transition) | `coldsearch` (+ `usearch` alias); search, extract, crawl, agent, status |
| Normalized capabilities | Current | `search`, `extract`, `crawl` as category views over provider tools; adapters + fanout/RRF |
| Provider-tool profile registry | Current | `ProviderToolProfile` per native tool; `tool list`/`tool info`; feature-predicate routing |
| Provider-tool call execution | Current | Networked `tool call <provider>.<tool>` over the profile registry |
| Config-driven routing | Current | `~/.config/coldsearch/config.toml`; provider pools per capability |
| Key and secret resolution | Current | `doppler:` refs and Doppler-injected environment variables preferred; `env:` refs and keyless providers supported; per-process pools |
| Basic cache store | Current | Read-through file cache for search/extract |
| Search history / research memory | Current | Durable execution records; recent/search/show exploration; stored fanout inspection and related prior work |
| Usage and audit logging | Current | JSONL usage log; richer flow logs and trace correlation Planned |
| Agent mode | Current | ReAct loop; OpenAI-compatible LLM dispatch |
| Key pool status and slot rotation | Current | `coldsearch keys`: reads each account's remaining allowance and re-points the one Doppler secret every tool reads; see `docs/components/keys.md` |
| Service / API entrypoints for normalized capabilities | Planned | Same core, thin wrappers |
| Execution backend seam | Current | `LocalExecutionBackend` owns in-process execution and is the seam for future backends |
| Remote / hybrid worker implementation | Deferred | Async jobs behind CLI; centralized secrets; see `plans/2026-06-22-epic-5-remote-agentic-execution.md` |
| Batch enrichment | Current (transition) | Resumable CLI JSONL jobs using the existing execution backend |

## Major Components

| Component | Status | Responsibility | Detail |
|-----------|--------|----------------|--------|
| MCP gateway | Current (draft) | Shared endpoint, tool dispatch, credentials, and call ledger | `docs/components/gateway.md` |
| Interface (`src/cli.ts`) | Current | Commands, JSON and human output | — |
| Execution backend | Current | Local seam for search, extract, crawl, agent | `docs/components/execution-backends.md` |
| Fanout engine | Current | Provider pools, fanout, RRF merge | `docs/ADRs/002-rrf-reranking.md` |
| Routing and request core | Current | Validation, keys, retries, timeouts, errors | `docs/components/routing-and-requests.md` |
| Provider adapters | Current | One module per vendor; shared schema | `docs/PROVIDERS.md` |
| Provider registry | Current | Capability matrix in code | `src/providers.ts` |
| Provider-tool profile registry | Current | Native tool params, common-view mappings, feature predicates | `docs/ADRs/005-provider-tool-profiles.md`, `src/registry/tool-profiles.ts` |
| Cache store | Current | Read-through JSON cache | `src/cache/` |
| Execution history and observability | Current | Durable, searchable execution history plus provider-partition inspection | `docs/components/cache-and-observability.md` |
| Agent | Current | ReAct + SSRF-safe fetch | `docs/ADRs/003-react-agent.md`, `docs/ADRs/004-ssrf-protection.md` |

## Architectural Invariants

- **Stable deployment.** Runtime tool listing, execution, and skill loading
  use locally approved artifacts. Upstream discovery cannot change the
  runtime catalog or execution path. Calls to vendor-hosted MCP endpoints
  belong to discovery and contract checks.
- **Config over code.** Routing, pools, keys, cache policy, and endpoints live in TOML, not hardcoded switches.
- **Doppler for secret injection.** Operator secrets should enter the process through Doppler-managed environment injection where possible; ColdSearch code reads normal environment variables, explicit `env:` refs, `doppler:` refs, or keyless provider config and must not log secret values.
- **Interface-agnostic core.** Routing, keys, retries, and normalization must not depend on whether the caller is CLI, API, or MCP (Planned entrypoints).
- **Comparable execution.** Fanout and per-provider error isolation enable cross-provider comparison (`docs/ADRs/001-fanout-architecture.md`).
- **Logging is a product surface.** Networked work, routing, cache lookup/retrieval, key selection by safe reference, retries, errors, timings, run IDs, and agent/tool flow should produce rich durable logs (`docs/NORTH_STAR.md` Audit First pillar).
- **History and cache are distinct.** History records what ColdSearch did and remains inspectable independently of cache expiry or clearing. Exact response replay is a supporting cache policy and remains freshness-controlled; related history never becomes an automatic cache hit (`docs/NORTH_STAR.md` G3).
- **Evaluation is observational.** Provider-effectiveness exploration uses accumulated executions and is not a release gate. Live native-vs-ColdSearch checks are integration conformance scoped to provider-facing changes, never routine benchmarks.
- **No lossy normalization.** Shared schemas are convenience; provider detail stays available when needed (`docs/NORTH_STAR.md` G4).
- **Provider coverage is documented.** Registry and `docs/PROVIDERS.md` Dual Matrix stay in sync (`npm run test:docs`).

## ADR Index

| ADR | Status | Summary |
|-----|--------|---------|
| `docs/ADRs/001-fanout-architecture.md` | accepted | Fanout with per-provider error isolation |
| `docs/ADRs/002-rrf-reranking.md` | accepted | RRF for cross-provider merge |
| `docs/ADRs/003-react-agent.md` | accepted | ReAct loop for agent mode |
| `docs/ADRs/004-ssrf-protection.md` | accepted | SSRF checks on agent fetch |
| `docs/ADRs/005-provider-tool-profiles.md` | accepted | Provider-tool profiles + feature-predicate routing |

## Gateway transition

- Start with the tools used by the target research workflows. Identify the
  pinned serving path and shipped skills for each provider variant.
- Prove serving works from approved artifacts before switching agents to the
  gateway. See the [rollout criteria](components/gateway.md#rollout-criteria).
- Inventory consumers of the existing CLI, batch, and history. Keep useful
  implementations or move their behavior to the gateway. Remove old entry
  points when their work is covered or explicitly retired.
- Update operator and agent entry docs at the same time. Preserve dated
  evidence and superseded designs as references.

## Open Architecture Questions

- What cache freshness defaults balance hits and stale results in agent loops?
- How will callers pass investigation identity across harnesses and sessions?

## Links

- `docs/NORTH_STAR.md` — intent, goals, pillars
- `docs/PROVIDERS.md` — provider and tool matrix
- `docs/CONFIGURATION.md` — config reference
- `docs/contributing/adding-a-provider.md` — adapter + provider-tool profile contract
- `docs/components/` — subsystem detail
- `plans/` — existing CLI plans and evidence (reference)
