import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CLIENTS, install, serverEntry, tunnelCommand } from '../dist/install.js';
import { login } from '../dist/auth/login.js';
import { store } from '../dist/lib/academic-store.js';
import { startLocalProbe } from '../dist/lib/local-probe.js';
import { resolveKey } from '../dist/lib/keyring.js';
import { configureStudent, keychainAccount } from '../dist/lib/account.js';

const root = mkdtempSync(join(tmpdir(), 'student-'));
process.env.BLACKBOARD_MCP_HOME = root;
process.env.PATH = root;
test.after(() => rmSync(root, { recursive: true, force: true }));

test('generated stdio launches the public build with no ambient URL, profile, probe or write privileges', async () => {
  for (const [allowWrites, count] of [
    [false, 87],
    [true, 98],
  ] as const) {
    const opts = { account: 'school', allowWrites };
    const entry = JSON.parse(install('generic', opts).snippet);
    const client = new Client({ name: 'isolated-entry', version: '1' });
    try {
      const transport = new StdioClientTransport({
        command: entry.command,
        args: entry.args,
        env: {
          HOME: root,
          PATH: root,
          BLACKBOARD_URL: 'https://other.example.invalid',
          BLACKBOARD_MCP_PROFILE: 'standard',
          BLACKBOARD_MCP_ALLOW_WRITES: '1',
          BLACKBOARD_MCP_ACADEMIC_ACTIONS: '1',
          BLACKBOARD_MCP_LOCAL_PROBE: join(root, 'ambient.sock'),
        },
      });
      await client.connect(transport);
      const tools = (await client.listTools()).tools;
      assert.equal(tools.length, count);
      assert.equal(
        tools.some((t) => t.name === 'bb_confirm_action'),
        allowWrites,
      );
      assert.ok(!tools.some((t) => /raw_request|start_quiz/.test(t.name)));
      const health = await client.callTool({ name: 'bb_health_status', arguments: {} });
      assert.equal((health.structuredContent as { authentication: string }).authentication, 'unconfigured');
      assert.equal(existsSync(join(root, 'ambient.sock')), false);
    } finally {
      await client.close();
    }
  }
});

test('tunnel instructions contain only the intended command and reject unsafe paths and names', () => {
  const recipe = install('chatgpt', { account: 'campus', pack: 'core' }).snippet;
  assert.ok(recipe.includes(tunnelCommand(serverEntry({ account: 'campus', pack: 'core' }))));
  assert.match(recipe, /--profile blackboard_community_campus/);
  assert.doesNotMatch(recipe, /--allow-writes|CONTROL_PLANE_API_KEY/);
  assert.throws(() => tunnelCommand({ command: 'node', args: ['file;echo'] }));
  for (const account of ['../other', 'a b', 'CON', 'aux', 'a\nb', '1'])
    assert.throws(() => serverEntry({ account }));
  assert.throws(() => serverEntry({ pack: 'unknown' }));
  assert.throws(() => install('chatgpt', { write: true }));
});

test('client JSON merge keeps other accounts and refuses malformed settings', () => {
  CLIENTS.cursor.configPath = join(root, 'settings.json');
  const file = CLIENTS.cursor.configPath;
  writeFileSync(file, JSON.stringify({ unrelated: 42, mcpServers: { existing: {} } }));
  install('cursor', { account: 'first', write: true });
  install('cursor', { account: 'second', write: true });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).mcpServers), [
    'existing',
    'blackboard_community_first',
    'blackboard_community_second',
  ]);
  for (const content of ['[1]', 'null', '{', '{"mcpServers":[]}']) {
    writeFileSync(file, content);
    assert.throws(() => install('cursor', { write: true }));
    assert.equal(readFileSync(file, 'utf8'), content);
  }
  assert.match(install('codex', { account: 'first' }).snippet, /blackboard_community_first.env/);
});

test('offline check uses temporary state and verifies the reduced catalog', () => {
  const cli = serverEntry().args[0]!;
  const command = execFileSync(process.execPath, [cli, 'check', '--pack', 'core'], {
    env: { HOME: root, PATH: root },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(command.length, 0);
});

test('a pasted request cannot silently switch the origin', async () => {
  await assert.rejects(
    login({
      url: 'https://one.example.invalid',
      cookie: "curl 'https://two.example.invalid/learn' -b 'sample=value'",
    }),
    /origin differs/,
  );
  await assert.rejects(
    login({ cookie: "curl 'http://one.example.invalid/learn' -b 'sample=value'" }),
    /must use https/,
  );
});

test('the local readiness socket is independent of academic reads', async () => {
  const socketPath = join(root, 'test.sock');
  const info = { version: 'test', academicActions: false, connected: true };
  const stop = await startLocalProbe(socketPath, () => info);
  try {
    const body = await new Promise<string>((resolve, reject) => {
      request({ socketPath, path: '/ready' }, (res) => {
        let text = '';
        res.on('data', (s) => (text += s));
        res.on('end', () => resolve(text));
      })
        .on('error', reject)
        .end();
    });
    assert.deepEqual(JSON.parse(body), info);
  } finally {
    await stop();
  }
});

test('compatible history can be reopened without creating a second history or escaping the state directory', () => {
  process.env.BLACKBOARD_MCP_HISTORY_FILE = 'previous.sqlite';
  store((db) => db.exec("INSERT INTO actions (id, state) VALUES ('example','uncertain')"));
  assert.equal(
    store((db) => db.prepare('SELECT state FROM actions').get()?.state),
    'uncertain',
  );
  assert.equal(existsSync(join(root, 'academic.sqlite')), false);
  for (const path of ['../other.sqlite', '/tmp/other.sqlite', 'renewal.sqlite']) {
    process.env.BLACKBOARD_MCP_HISTORY_FILE = path;
    assert.throws(() => store(() => {}));
  }
  delete process.env.BLACKBOARD_MCP_HISTORY_FILE;
});

test('named accounts keep distinct keys and state, and key reads never replace an unavailable key', async () => {
  const base = join(root, 'profiles');
  mkdirSync(base);
  configureStudent({ root: base, account: 'first' });
  const first = keychainAccount();
  await assert.rejects(resolveKey(false), { code: 'NOT_AUTHENTICATED' });
  const a = await resolveKey();
  configureStudent({ root: base, account: 'second' });
  assert.notEqual(keychainAccount(), first);
  assert.notDeepEqual(await resolveKey(), a);
  configureStudent({ root: base, account: 'first' });
  assert.equal(keychainAccount(), first);
  assert.deepEqual(await resolveKey(false), a);
});
