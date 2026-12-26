import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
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

test('CLI rejects mistakes before touching an account or an unrelated client', () => {
  const cli = serverEntry().args[0]!;
  const dir = mkdtempSync(join(root, 'typo-'));
  const stored = join(dir, 'session.enc');
  writeFileSync(stored, 'sentinel');
  for (const args of [
    ['auth', 'logout', '--acount', 'school'],
    ['auth', 'logout', '--account'],
    ['auth', 'logout', 'school'],
    ['auth', 'logout', '--purge=false'],
    ['auth', 'logout', '--account=school', '--account', 'other'],
    ['auth', 'login', '--url', '--account', 'school'],
    ['auth', 'login', '--no-browser', '--paste'],
    ['install', '--write', 'codex', '--unknown'],
    ['install', 'codex', '--write'],
    ['install', 'cursor', '--profile', 'school'],
  ]) {
    assert.throws(() =>
      execFileSync(process.execPath, [cli, ...args], {
        timeout: 10000,
        env: { HOME: dir, PATH: dir, BLACKBOARD_MCP_HOME: dir },
        stdio: 'pipe',
      }),
    );
    assert.equal(readFileSync(stored, 'utf8'), 'sentinel');
  }
});

test('generic install emits parseable JSON and switches never consume the client name', () => {
  const cli = serverEntry().args[0]!;
  const entry = JSON.parse(
    execFileSync(
      process.execPath,
      [cli, 'install', '--allow-writes', 'generic', '--account=campus', '--pack', 'planning'],
      { encoding: 'utf8', env: { HOME: root, PATH: root }, stdio: 'pipe' },
    ),
  );
  assert.ok(entry.args.includes('--allow-writes'));
  assert.deepEqual(entry.args.slice(-5), ['--pack', 'planning', '--account', 'campus', '--allow-writes']);
});

test('offline preflight checks the requested supervised catalog without reading the account', async () => {
  const { checkInstallation } = await import('../dist/lib/check.js');
  assert.match(await checkInstallation('all', true), /98 tools with supervised actions/);
  assert.match(await checkInstallation('core', true), /44 tools with supervised actions/);
});

test('named login and status distinguish verified identity, unavailable lifetime and expiration', () => {
  const cli = serverEntry().args[0]!;
  const dir = mkdtempSync(join(root, 'named-login-'));
  const fixture = join(dir, 'provider.mjs');
  writeFileSync(
    fixture,
    [
      'globalThis.fetch=async(url,options)=>{',
      "  if(url.origin!=='https://campus.example.invalid'||options.method!=='GET') throw new Error('Unexpected request');",
      "  if(url.pathname.endsWith('/users/me')) return Response.json({id:process.env.OWNER});",
      "  if(url.pathname.endsWith('/timeUntilBbSessionInactive')) return process.env.TTL==='denied' ? new Response('',{status:403}) : Response.json({seconds:Number(process.env.TTL)});",
      "  throw new Error('Unexpected path');",
      '};',
    ].join('\n'),
  );
  function run(command: string[], ttl = 'denied', owner = '_1_1', input = '') {
    const output = spawnSync(
      process.execPath,
      ['--import', fixture, cli, 'auth', ...command, '--account', 'campus'],
      {
        input,
        encoding: 'utf8',
        timeout: 15000,
        env: {
          HOME: dir,
          PATH: dir,
          BLACKBOARD_MCP_HOME: dir,
          OWNER: owner,
          TTL: ttl,
          BLACKBOARD_MCP_LOG_LEVEL: 'silent',
        },
      },
    );
    assert.ifError(output.error);
    assert.doesNotMatch(output.stderr + output.stdout, /never-log|_1_1|_2_1/);
    return output;
  }
  const signedIn = run(
    ['login', '--paste', '--no-browser', '--url', 'https://campus.example.invalid'],
    'denied',
    '_1_1',
    'JSESSIONID=never-log\n\n',
  );
  assert.equal(signedIn.status, 0, signedIn.stderr);
  assert.ok(existsSync(join(dir, 'accounts', 'campus', 'session.enc')));
  assert.ok(!existsSync(join(dir, 'session.enc')));
  const partial = run(['status']);
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(partial.stderr, /Identity verified/);
  assert.match(partial.stderr, /lifetime unavailable \(FORBIDDEN\)/);
  assert.equal(run(['status'], '0').status, 1);
  assert.equal(run(['status'], '300', '_2_1').status, 1);
  assert.match(run(['status'], '1').stderr, /1 min/);
});

test('student ZIP quick start links resolve and its commands match the installer', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const setup = readFileSync(new URL('../setup.mjs', import.meta.url), 'utf8');
  const commands = readme.match(/^node dist\/cli\.js .+$/gm);
  assert.deepEqual(commands, [
    'node dist/cli.js auth login --account campus --url https://tu-universidad.example.edu',
    'node dist/cli.js auth status --account campus',
    'node dist/cli.js install generic --account campus',
  ]);
  for (const command of commands) assert.ok(setup.includes(command), command);
  for (const [, link] of readme.matchAll(/\]\(([^)]+)\)/g)) {
    if (link?.startsWith('https://')) continue;
    assert.match(link!, /^(guide\/[\w.-]+\.md|LICENSE)$/);
    assert.ok(existsSync(new URL('../' + link, import.meta.url)), link);
  }
});
