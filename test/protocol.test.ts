import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'dist', 'cli.js');

interface RpcResponse {
  id?: number;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

/**
 * Drives the built server over stdio and returns the responses.
 *
 * Runs against a throwaway state directory so the suite can never read or
 * mutate a real stored session.
 */
async function rpc(requests: Array<Record<string, unknown>>, profile = 'standard', actions = false): Promise<RpcResponse[]> {
  const home = mkdtempSync(join(tmpdir(), 'bbmcp-test-'));
  const child = spawn(process.execPath, [cli], {
    env: {
      ...process.env,
      BLACKBOARD_MCP_HOME: home,
      BLACKBOARD_MCP_LOG_LEVEL: 'silent',
      BLACKBOARD_MCP_PROFILE: profile,
      // Guarantee no inherited configuration leaks in.
      BLACKBOARD_URL: '',
      BLACKBOARD_COOKIE: '',
      BLACKBOARD_MCP_ACADEMIC_ACTIONS: actions ? '1' : '',
      BLACKBOARD_MCP_PACK: 'all',
      BLACKBOARD_MCP_LOCAL_PROBE: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const ids = new Set(requests.flatMap(r => typeof r.id === 'number' ? [r.id] : []));
  const responses: RpcResponse[] = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  try {
    await new Promise<void>((resolve,reject) => {
      const timer = setTimeout(() => reject(new Error('MCP response timeout')), 15_000);
      child.once('error', reject);
      child.once('exit', () => {
        clearTimeout(timer);
        if (ids.size) reject(new Error('MCP exited before responding'));
      });
      child.stdout.on('data', chunk => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          const response = JSON.parse(line) as RpcResponse;
          responses.push(response);
          if (response.id !== undefined) ids.delete(response.id);
        }
        if (!ids.size) {
          clearTimeout(timer);
          resolve();
        }
      });
      for (const req of requests) child.stdin.write(JSON.stringify(req)+'\n');
    });
    return responses;
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
    rmSync(home,{recursive:true,force:true});
  }
}

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  },
};

const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };

test('initializes and reports server identity', async () => {
  const [res] = await rpc([initialize]);
  assert.ok(res, 'no response to initialize');
  assert.equal(res.error, undefined);
  const info = res.result?.serverInfo as { name?: string } | undefined;
  assert.equal(info?.name, 'blackboard-mcp-community');
  assert.ok(
    typeof res.result?.instructions === 'string' &&
      (res.result.instructions as string).includes('bb_list_courses'),
    'instructions should point the model at bb_list_courses',
  );
});

test('lists every tool group without a stored session', async () => {
  const responses = await rpc([
    initialize,
    initialized,
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);
  const listing = responses.find((r) => r.id === 2);
  assert.ok(listing, 'no tools/list response');
  const tools = (listing.result?.tools ?? []) as Array<{ name: string; description?: string }>;

  // Capability listing must not require authentication: a client that cannot
  // enumerate tools before login is unusable.
  assert.ok(tools.length >= 20, `expected 20+ tools, got ${tools.length}`);

  for (const expected of [
    'bb_whoami', 'bb_session_status', 'bb_list_courses', 'bb_get_course',
    'bb_browse_course', 'bb_get_content', 'bb_search_content',
    'bb_read_file', 'bb_download_file', 'bb_list_files',
    'bb_list_grades', 'bb_get_grade_detail', 'bb_grade_summary',
    'bb_todo', 'bb_calendar', 'bb_announcements', 'bb_activity_stream', 'bb_get_full_message',
    'bb_raw_request', 'bb_batch_request', 'bb_list_endpoints',
  ]) {
    assert.ok(
      tools.some((t) => t.name === expected),
      `missing tool: ${expected}`,
    );
  }

  // Every tool needs a description; that text is how the model chooses.
  for (const t of tools) {
    assert.ok(t.description && t.description.length > 30, `${t.name} lacks a useful description`);
  }
});

test('exposes prompts and resources', async () => {
  const responses = await rpc([
    initialize,
    initialized,
    { jsonrpc: '2.0', id: 3, method: 'prompts/list' },
    { jsonrpc: '2.0', id: 4, method: 'resources/list' },
  ]);

  const prompts = (responses.find((r) => r.id === 3)?.result?.prompts ?? []) as Array<{ name: string }>;
  for (const expected of ['whats_due', 'course_briefing', 'study_pack', 'catch_up', 'grade_report']) {
    assert.ok(prompts.some((p) => p.name === expected), `missing prompt: ${expected}`);
  }

  const resources = (responses.find((r) => r.id === 4)?.result?.resources ?? []) as Array<{ uri: string }>;
  assert.ok(resources.some((r) => r.uri === 'blackboard://courses'), 'missing courses resource');
});

test('Academic exposes academic reads and excludes generic and write tools', async () => {
  const responses = await rpc([
    initialize,
    initialized,
    { jsonrpc: '2.0', id: 20, method: 'tools/list' },
  ], '');
  const tools = (responses.find((r) => r.id === 20)?.result?.tools ?? []) as Array<{
    name: string;
    annotations?: { readOnlyHint?: boolean };
  }>;
  const names = new Set(tools.map((tool) => tool.name));
  assert.ok(names.has('bb_get_full_message'));
  assert.ok(names.has('bb_list_courses'));
  assert.ok(names.has('bb_read_file'));
  assert.ok(names.has('bb_health_status'));
  assert.ok(names.has('bb_daily_summary'));
  for (const name of ['bb_raw_request', 'bb_batch_request', 'bb_mark_reviewed', 'bb_submit_assignment', 'bb_submit_quiz_attempt']) {
    assert.equal(names.has(name), false, name);
  }
  assert.ok(tools.every((tool) => tool.annotations?.readOnlyHint === true));
});

test('Academic answers modern discovery and health calls through stdio without a legacy handshake', async () => {
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const responses = await rpc([
    { jsonrpc: '2.0', id: 30, method: 'server/discover', params: { _meta } },
    { jsonrpc: '2.0', id: 31, method: 'tools/list', params: { _meta } },
    { jsonrpc: '2.0', id: 32, method: 'tools/call', params: { _meta, name: 'bb_health_status', arguments: {} } },
  ], 'academic');
  const discover = responses.find(({ id }) => id === 30)?.result;
  assert.deepEqual(discover?.supportedVersions, ['2026-07-28']);
  assert.deepEqual(discover?.capabilities, { tools: {} });
  for (const id of [30, 31, 32]) {
    const response = responses.find((item) => item.id === id);
    assert.equal(response?.error, undefined);
    assert.equal(response?.result?.resultType, 'complete');
    const meta = response?.result?._meta as Record<string, { name: string }> | undefined;
    assert.equal(meta?.['io.modelcontextprotocol/serverInfo']?.name, 'blackboard-mcp-community');
  }
  assert.ok(Array.isArray(responses.find(({ id }) => id === 31)?.result?.tools));
  assert.ok(responses.find(({ id }) => id === 32)?.result?.structuredContent);
});

test('an unauthenticated tool call returns a hint, not a crash', async () => {
  const responses = await rpc([
    initialize,
    initialized,
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'bb_whoami', arguments: {} } },
  ]);

  const call = responses.find((r) => r.id === 5);
  assert.ok(call, 'no tools/call response');
  assert.equal(call.error, undefined, 'should not be a protocol error');
  assert.equal(call.result?.isError, true, 'should be flagged as a tool error');

  const content = (call.result?.content ?? []) as Array<{ text?: string }>;
  const body = content.map((c) => c.text ?? '').join('\n');
  assert.match(body, /NOT_CONFIGURED|NOT_AUTHENTICATED/, 'should name the error code');
  assert.match(body, /auth login/, 'should tell the user how to fix it');
});

test('the submission tool is declared as destructive and demands confirmation', async () => {
  const responses = await rpc([
    initialize,
    initialized,
    { jsonrpc: '2.0', id: 6, method: 'tools/list' },
  ]);
  const tools = (responses.find((r) => r.id === 6)?.result?.tools ?? []) as Array<{
    name: string;
    description?: string;
    annotations?: Record<string, unknown>;
    inputSchema?: { required?: string[]; properties?: Record<string, unknown> };
  }>;

  const submit = tools.find((t) => t.name === 'bb_submit_assignment');
  assert.ok(submit, 'bb_submit_assignment should be registered');

  // A client showing tool annotations must be able to warn before this runs.
  assert.equal(submit.annotations?.readOnlyHint, false);
  assert.equal(submit.annotations?.destructiveHint, true);
  assert.equal(submit.annotations?.idempotentHint, false);

  // `confirm` must be required, so a model cannot submit by omitting it.
  assert.ok(
    submit.inputSchema?.required?.includes('confirm'),
    'confirm must be a required parameter',
  );

  // The description has to state the irreversibility, since that is the only
  // signal a model gets before deciding to call it.
  assert.match(submit.description ?? '', /CANNOT be undone|irreversible/i);

  // Saving a draft is the safe counterpart and must not be flagged destructive.
  const draft = tools.find((t) => t.name === 'bb_save_draft');
  assert.ok(draft, 'bb_save_draft should be registered');
  assert.equal(draft.annotations?.destructiveHint, false);

  // Quiz submission is the highest-stakes write in the package: an auto-graded
  // test scores on submit, so it carries the same gates.
  const quiz = tools.find((t) => t.name === 'bb_submit_quiz_attempt');
  assert.ok(quiz, 'bb_submit_quiz_attempt should be registered');
  assert.equal(quiz.annotations?.destructiveHint, true);
  assert.equal(quiz.annotations?.idempotentHint, false);
  assert.ok(
    quiz.inputSchema?.required?.includes('confirm'),
    'confirm must be required on quiz submission',
  );
  assert.match(quiz.description ?? '', /[Ii]rreversible/);

  // No write tool may claim to be read-only.
  for (const name of [
    'bb_submit_assignment', 'bb_submit_quiz_attempt', 'bb_save_draft',
    'bb_mark_reviewed', 'bb_save_quiz_answer', 'bb_start_quiz_attempt',
  ]) {
    const t = tools.find((x) => x.name === name);
    assert.equal(t?.annotations?.readOnlyHint, false, `${name} must not be readOnly`);
  }

  // Answer writing is a supported write. It is not destructive, because an
  // answer can be overwritten until the attempt is submitted, but it must not
  // claim to be read-only either.
  const answer = tools.find((t) => t.name === 'bb_save_quiz_answer');
  assert.ok(answer, 'bb_save_quiz_answer should be registered');
  assert.equal(answer.annotations?.readOnlyHint, false);
  assert.equal(answer.annotations?.destructiveHint, false);
});

test('tunnel discovery with supervised actions includes all 98 names and the new reports', async () => {
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const replies = await rpc([
    {jsonrpc:'2.0',id:1,method:'server/discover',params:{_meta}},
    {jsonrpc:'2.0',id:2,method:'tools/list',params:{_meta}},
    {jsonrpc:'2.0',id:3,method:'tools/call',params:{_meta,name:'bb_health_status',arguments:{}}},
  ], 'academic', true);
  const listing = replies.find(row=>row.id===2)?.result;
  assert.equal(listing?.resultType,'complete');
  const tools = listing?.tools as {name:string}[];
  const names = new Set(tools.map(tool => tool.name));
  assert.equal(names.size,98);
  assert.equal(tools.length,names.size);
  for (const name of ['bb_confirm_action','bb_syllabus_locator','bb_deadline_during_event','bb_submission_ledger']) assert.ok(names.has(name));
  assert.ok(!names.has('bb_raw_request'));
  const health = replies.find(row=>row.id===3)?.result?.structuredContent as Record<string,unknown>;
  assert.equal(health.academicActions,true);
  assert.equal(health.authentication,'unconfigured');
});
