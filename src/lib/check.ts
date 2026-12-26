import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validPack } from './account.js';
import { BlackboardError } from './errors.js';

export async function checkInstallation(pack = 'all') {
  validPack(pack);
  const tmp = mkdtempSync(join(tmpdir(), 'blackboard-check-'));
  const client = new Client({ name: 'student-preflight', version: '1' });
  try {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(new URL('../cli.js', import.meta.url)),
        'serve',
        '--student',
        '--state-root',
        tmp,
        '--account',
        'offline',
        '--pack',
        pack,
      ],
      env: { HOME: tmp, USERPROFILE: tmp, BLACKBOARD_MCP_LOG_LEVEL: 'silent', PATH: tmp },
      stderr: 'ignore',
    });
    await client.connect(transport, { timeout: 15000 });
    const tools = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor });
      for (const tool of page.tools) {
        if (!tool.annotations?.readOnlyHint || tools.has(tool.name)) throw new Error();
        tools.add(tool.name);
      }
      cursor = page.nextCursor;
    } while (cursor);
    const result = await client.callTool({ name: 'bb_health_status', arguments: {} });
    if (
      !tools.has('bb_daily_summary') ||
      result.isError ||
      (result.structuredContent as { authentication?: unknown } | undefined)?.authentication !==
        'unconfigured' ||
      tools.size !== (pack === 'all' ? 87 : pack === 'core' ? 33 : 42)
    )
      throw new Error();
    return (
      'MCP ' +
      client.getServerVersion()?.version +
      ' OK · ' +
      tools.size +
      ' read-only tools · initialize/list/call · offline, no account or tunnel checked'
    );
  } catch {
    throw new BlackboardError(
      'BAD_INPUT',
      'Local MCP verification failed. Check Node and reinstall the locked dependencies.',
    );
  } finally {
    await client.close().catch(() => {});
    rmSync(tmp, { force: true, recursive: true });
  }
}
