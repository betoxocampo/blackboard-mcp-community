// Pack and unpack actual consumer bytes, using the lockfile installation for offline dependencies.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';

const work = mkdtempSync(join(tmpdir(), 'student-package-'));
const meta = JSON.parse(readFileSync('package.json', 'utf8'));
try {
  const [manifest] = JSON.parse(
    execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', work], { encoding: 'utf8' }),
  );
  for (const file of manifest.files)
    assert.match(file.path, /^(dist\/|guide\/|LICENSE$|README.md$|package.json$)/);
  execFileSync('tar', ['-xzf', join(work, manifest.filename), '-C', work]);
  const root = join(work, 'package');
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  const adapter = await import(pathToFileURL(join(root, meta.exports['./notion-preview'].import)).href);
  assert.equal(adapter.previewNotion({}).status, 'disabled');
  const cli = join(root, meta.bin[meta.name]);
  const preload = join(work, 'synthetic.mjs');
  writeFileSync(
    preload,
    [
      "import {Session,saveConfig} from './package/dist/index.js';",
      "const baseUrl='https://campus.example.invalid';",
      'saveConfig({baseUrl});',
      "const session=await Session.fromCookieHeader(baseUrl,'JSESSIONID=fixture');",
      "session.user={id:'_1_1'};",
      'await session.persist();',
      'globalThis.fetch=async(url,opts)=>{',
      " if(url.origin!==baseUrl||opts.method!=='GET') throw Error('Not a fixture read');",
      " if(url.pathname.endsWith('/users/me')) return Response.json({id:'_1_1'});",
      " if(url.pathname.endsWith('/attendanceRecords')) return Response.json({results:[{userId:'_1_1',status:'Present',date:'2026-03-03T00:00:00Z'}]});",
      " if(url.pathname.endsWith('/timeUntilBbSessionInactive')) return Response.json({seconds:3000});",
      " return new Response('',{status:403});",
      '};',
    ].join('\n'),
  );
  for (const [pack, count] of [
    ['all', 87],
    ['core', 33],
    ['campus', 42],
  ]) {
    const consumer = new Client({ name: 'installed-package-check', version: '1' });
    try {
      await consumer.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ['--import', pathToFileURL(preload).href, cli],
          env: {
            HOME: work,
            BLACKBOARD_MCP_HOME: work,
            BLACKBOARD_MCP_LOG_LEVEL: 'silent',
            BLACKBOARD_MCP_PACK: pack,
            PATH: work,
            BLACKBOARD_MCP_PROFILE: 'academic',
          },
        }),
      );
      assert.equal(consumer.getServerVersion().version, meta.version);
      const { tools } = await consumer.listTools();
      assert.equal(tools.length, count);
      assert.ok(
        !tools.some((t) => /raw_request|submit_|confirm_action|mark_message_read|open_message/.test(t.name)),
      );
      const result = await consumer.callTool({ name: 'bb_health_status', arguments: {} });
      assert.equal(result.structuredContent.authentication, 'valid');
      assert.equal(result.structuredContent.lastVerifiedRenewalAt, null);
      if (pack !== 'core') {
        const trend = await consumer.callTool({
          name: 'bb_attendance_trend',
          arguments: { courseId: '_2_1', cutoff: '2026-03-01T00:00:00Z' },
        });
        assert.equal(trend.structuredContent.items[0].after, 1);
        const denied = await consumer.callTool({ name: 'bb_course_access', arguments: { courseId: '_2_1' } });
        assert.equal(denied.structuredContent.status, 'partial');
        assert.equal(denied.structuredContent.sources.filter((s) => s.status === 'denied').length, 4);
      }
      console.log(meta.version, pack, count, 'initialize/list/call OK');
    } finally {
      await consumer.close();
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
