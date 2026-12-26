import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { install, serverEntry } from '../dist/install.js';
import { isAcademicProfile, loadConfigOrNull } from '../dist/config.js';

test('install points to this build and keeps the original client entry separate', () => {
  const entry = serverEntry();
  assert.equal(entry.command, process.execPath);
  assert.equal(entry.args[0],fileURLToPath(new URL('../dist/cli.js', import.meta.url)));
  assert.deepEqual(entry.args.slice(1,4),['serve','--student','--state-root']);
  assert.deepEqual(entry.args.slice(-2),['--pack','all']);
  assert.deepEqual(entry.env, { BLACKBOARD_MCP_PROFILE: 'academic', BLACKBOARD_MCP_ACADEMIC_ACTIONS: '0' });
  assert.match(install('codex').snippet, /\[mcp_servers\.blackboard_community\]/);
  assert.deepEqual(JSON.parse(install('cursor').snippet).mcpServers, { blackboard_community: entry });
  assert.equal(serverEntry({ allowWrites: true }).env?.BLACKBOARD_MCP_ACADEMIC_ACTIONS, '1');
});

test('missing or unrecognised profiles cannot grant generic write access', (t) => {
  const saved = process.env;
  const home = mkdtempSync(join(tmpdir(), 'bb-community-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  process.env = { BLACKBOARD_MCP_HOME: home, BLACKBOARD_URL: 'https://example.invalid', BLACKBOARD_MCP_ALLOW_WRITES: '1' };
  t.after(() => { process.env = saved; });
  assert.equal(isAcademicProfile(), true);
  assert.equal(loadConfigOrNull()?.allowWrites, false);
  process.env.BLACKBOARD_MCP_PROFILE = 'typo';
  process.env.BLACKBOARD_MCP_ACADEMIC_ACTIONS = '1';
  assert.equal(isAcademicProfile(), true);
  assert.equal(loadConfigOrNull()?.allowWrites, false);
});
