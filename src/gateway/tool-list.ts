import type { Tool } from "@modelcontextprotocol/server";
import type { UpstreamClient } from "./core.js";

/** Read every page of an upstream tool list before using it or reporting it. */
export async function listAllTools(client: UpstreamClient): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const listing = await client.listTools(cursor === undefined ? undefined : { cursor });
    tools.push(...listing.tools);
    cursor = listing.nextCursor;
    if (!cursor) return tools;
  }
  throw new Error("tool list did not end within 100 pages");
}
