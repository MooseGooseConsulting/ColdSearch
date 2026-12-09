---
title: North Star
date: 2026-06-22
author: Patrick MacLyman
status: living
---

# North Star

## Why This Exists

Agents should connect to one ColdSearch MCP service hosted on our internal
network. The service provides useful tools from multiple search providers,
keeps their credentials and configuration in one place, and records each
attempt so an operator can see what ran and how it worked. Provider-specific
parameters and results remain available where they matter.

## In / Out

**In** — A provider-tool call, a query, a URL, or a batch of requests. The
shared agent entry point is the authenticated HTTP MCP endpoint.

**Out** — Provider results, common views where useful, and an inspectable
call record with provenance. Searchable shared history is a gateway goal.

## What This Is Not

- **Not a pile of disconnected provider wrappers.** Provider tools should be reachable, but through one audited ColdSearch surface with shared config, logging, key handling, and cache behavior.
- **Not blind model-directed routing.** The model or caller may request a provider tool when that is intentional, but default routing should be controlled, observable, and comparable.
- **Not obligated to expose every niche vertical.** Broadly useful provider tools should be available. Narrow surfaces such as specialized academic/legal verticals can stay deferred until there is a real workflow.
- **Not lossy normalization.** Common views are convenience layers. ColdSearch must preserve raw provider details needed for evaluation, debugging, advanced use, or provider-specific workflows.
- **Not paying per token for Anthropic.** When ColdSearch needs LLM synthesis, it calls a configured OpenAI-compatible endpoint; which model sits behind it is configuration. Claude is allowed only when it bills to the Claude subscription or its included monthly API credit, never pay-per-token, including Claude through OpenRouter, Kilo, Bedrock or Vertex.

## Goals

These goals are aspirations, not necessarily a reflection of the current codebase.

**G1: Unified Access To Provider Tools.** Configure each harness once.
Cover the provider tool surfaces of Parallel, Firecrawl, Exa, Tavily, and
Bright Data first. Let callers select toolsets or discover individual tools.
Run provider MCP implementations on infrastructure we control or call
provider APIs from local integrations. Use vendor-hosted MCP endpoints for
discovery and comparison. See the [provider catalog design](components/provider-catalog.md).

**G2: Compare Provider Effectiveness.** ColdSearch should make it practical to run comparable work across providers, inspect the results, and learn which tools work best for which jobs.

**G3: Search And Reuse Prior Work.** Give agents searchable access to prior
calls and results within an investigation so they can avoid spending another
request on the same evidence. Preserve deliberate retries, freshness checks,
and independent corroboration. Exact response replay is acceptable when
explicit and allowed by freshness policy.

**G4: Preserve Useful Provider Detail.** Common outputs should be easy to consume, but raw provider details should remain accessible when they matter.

**G5. Maintain the Provider Catalog.** Track each published server variant,
API contract, and skill. Make it easy to find the operation needed and see
what it takes. Flag upstream changes to tools, expected configuration, and
instructions so the served catalog changes deliberately.

## Transition

The gateway is the primary direction. Existing CLI commands, history, and
batch execution remain available during migration. Record which workflows are
kept, moved to the gateway, or retired. Retire the old code and active
instructions together once each decision is made, and keep dated reviews and
evidence available as references.

## Pillars

**Comparable Execution.** The runtime should make it easy to compare provider/tool performance instead of hiding every execution choice behind an opaque answer.

**Searchable Cache, Not Blind Replay.** Cached work should become a searchable recent-results corpus that can be inspected and reused. Avoid building a heavy bespoke cache layer unless a package or simple local store makes it painless; prefer surfacing relevant prior items over silently replaying old responses.

**Audit First.** Important calls should leave inspectable traces. Logging is not an afterthought or a debug-only aid; it is part of how ColdSearch earns trust, compares providers, tracks free-quota/key usage, and explains agent behavior after the fact.

**Fail Visible.** When something breaks, the error should make it obvious whether the issue is config, credentials, provider reachability, quota/rate limits, unsupported capability, or provider-specific behavior.
