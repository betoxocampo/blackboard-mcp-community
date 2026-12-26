import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getClient, guard } from '../tools/helpers.js';
import { campus } from './campus.js';
import { planning } from './planning.js';
import { materials } from './materials.js';
import { marks } from './marks.js';
import { work } from './work.js';
import { community } from './community.js';

export const packs = { campus, planning, materials, marks, work, community };

export function registerReports(server: McpServer, load = getClient) {
  const selected = process.env.BLACKBOARD_MCP_PACK || 'all';
  for (const [pack, reports] of Object.entries(packs)) {
    if (selected !== 'all' && selected !== pack) continue;
    for (const r of reports) {
      server.registerTool(
        r.name,
        {
          title: r.question,
          description: r.description + ' Check sources, gaps and nextOffset.',
          inputSchema: z.strictObject(r.inputSchema),
          annotations: { readOnlyHint: true, openWorldHint: true },
        },
        guard(r.name, async (args: Record<string, unknown>) => r.execute(await load(), args)),
      );
    }
  }
}
