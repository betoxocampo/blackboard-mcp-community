import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Session, createServer, loadConfigOrNull, saveConfig } from '../dist/index.js';

test('original academic reads work through the Academic MCP catalog on a synthetic Blackboard tenant', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'bb-academics-'));
  process.env.BLACKBOARD_MCP_HOME = home;
  process.env.BLACKBOARD_MCP_PROFILE = 'academic';
  process.env.BLACKBOARD_MCP_ALLOW_WRITES = '1';
  const baseUrl = 'https://synthetic.invalid';
  saveConfig({ baseUrl, allowWrites: true });
  assert.equal(loadConfigOrNull()?.allowWrites, false);
  await (await Session.fromCookieHeader(baseUrl, 'JSESSIONID=fixture')).persist();

  const courseId = '_100_1';
  const contentId = '_200_1';
  const forumId = '_300_1';
  const course = { id: courseId, name: 'Synthetic Ethics', term: { name: 'Test Term' } };
  const calendar = { results: [{ id: '_4_1', title: 'Class session', startDate: '2026-12-08T17:00:00Z' }] };
  const calls = new Map<string, unknown>([
    ['/users/me', { id: '_1_1', givenName: 'Synthetic', familyName: 'Student', userName: 'private-username', studentId: 'private-id', emailAddress: 'private@example.invalid' }],
    ['/courses/' + courseId, course],
    ['/courses/' + courseId + '/calendars/calendarItems', calendar],
    ['/calendars/calendarItems', calendar],
    ['/courses/' + courseId + '/contents/' + contentId, {
      id: contentId, title: 'Assigned reading', body: { displayText: '<p>Read chapter three.</p><a href="https://synthetic.invalid/guide?signature=private-file">Guide</a>' },
    }],
    ['/courses/' + courseId + '/contents/' + contentId + '/attachments', { results: [] }],
    ['/courses/' + courseId + '/discussionboards/default/forums/' + forumId + '/messages', {
      results: [{ id: '_9_1', subject: 'Course discussion', body: { rawText: 'Reading question' } }],
    }],
    ['/courses/conversations/counts', { unread: 1 }],
    ['/messages/summary', { unread: 1 }],
    ['/streams/ultra', { sv_streamEntries: [{ se_itemTitle: 'New practice material', se_courseId: courseId }], sv_extras: { sx_courses: [course] } }],
  ]);
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    assert.equal(input.origin, baseUrl);
    const path = input.pathname.replace(/^\/learn\/api\/v1/, '');
    assert.ok(calls.has(path), 'unexpected API path ' + path);
    if (path === '/streams/ultra') {
      assert.equal(init.method, 'POST');
      assert.equal(JSON.parse(String(init.body)).retrieveOnly, true);
    } else assert.equal(init.method, 'GET');
    return Response.json(calls.get(path));
  });

  const mcp = createServer();
  const consumer = new Client({ name: 'academic-fixture', version: '1.0.0' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await mcp.connect(remote);
    await consumer.connect(local);
    const scenarios: Array<[string, Record<string, unknown>, RegExp]> = [
      ['bb_whoami', {}, /Synthetic Student/],
      ['bb_get_course', { courseId, includeTools: false }, /Synthetic Ethics/],
      ['bb_calendar', { days: 7 }, /Class session/],
      ['bb_course_schedule', { courseId }, /Class session/],
      ['bb_get_content', { courseId, contentId }, /Read chapter three/],
      ['bb_list_discussions', { courseId, forumId }, /Reading question/],
      ['bb_unread_counts', {}, /"unread": 1/],
      ['bb_activity_stream', {}, /New practice material/],
    ];
    for (const [name, args, expected] of scenarios) {
      const result = await consumer.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, name);
      assert.ok(Array.isArray(result.content));
      const body = result.content.map((part) => part.type === 'text' ? part.text : '').join('\n');
      assert.match(body, expected, name);
      assert.doesNotMatch(body, /private-|private@example\.invalid/, name);
    }
  } finally {
    await consumer.close();
    await mcp.close();
    rmSync(home, { recursive: true, force: true });
  }
});
