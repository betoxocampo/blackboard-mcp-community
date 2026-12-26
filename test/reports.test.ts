import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { packs, registerReports } from '../dist/reports/index.js';
import type { BlackboardClient } from '../dist/client/index.js';
import { BlackboardError } from '../dist/lib/errors.js';

const me = '_99_1',
  courseId = '_1_1',
  columnId = '_6_1';
const start = '2026-03-02T11:00:00Z',
  end = '2026-03-02T12:00:00Z';
const column = {
  id: columnId,
  courseId,
  possible: 10,
  gradesReleased: true,
  gradingSchemaId: '_26_1',
  columnName: 'Lab',
  isAttemptBased: true,
  dueDate: end,
  gradebookCategoryId: '_40_1',
  hasRubricAssociations: true,
  associatedRubrics: [{ title: 'Lab', criteria: [{ title: 'Evidence' }] }],
};
const grade = {
  id: '_10_1',
  userId: me,
  columnId,
  column,
  effectiveScore: 8,
  lastAttemptId: '_20_1',
  firstAttemptId: '_19_1',
  displayGrade: { isOverride: true },
  lastOverrideDate: end,
};
const course = { id: courseId, name: 'Lab', termId: '_3_1' };
const handler = 'resource/x-bb-file';
function item(id: string) {
  return {
    id,
    courseId,
    title: 'Lab syllabus',
    state: 'STARTED',
    modifiedDate: end,
    body: { rawText: 'Energía del laboratorio https://docs.example.invalid/p?never-disclose' },
    contentHandler: handler,
    contentDetail: {
      [handler]: {
        file: { fileName: 'Lab.pdf', mimeType: 'application/pdf', fileSize: 2048 },
        test: { deploymentSettings: { timeLimit: id === '_4_1' ? 30 : 60 } },
      },
    },
  };
}
const thread = { id: '_9_1', subject: 'Lab', userId: me, createdDate: start, replyCount: 1, isAnonymous: false };
function tenant() {
  return {
    config: { maxDownloadBytes: 4096 },
    http: { generation: 0, session: { jar: {}, user: { id: me } }, adoptStoredSession: async () => false },
    selfId: async () => me,
    listCourses: async () => [
      { id: '_2_1', userId: me, courseId, course, enrollmentDate: start, lastAccessDate: start },
    ],
    listTerms: async () => [{ id: '_3_1', name: 'Spring', startDate: start }],
    getCourse: async (id: string) => ({ ...course, id, name: id === courseId ? 'Lab' : 'Lab II' }),
    listRoster: async () => [{ role: 'P', user: { givenName: 'Professor', id: '_17_1' } }],
    listGroups: async () => [
      { id: '_11_1', maximumEnrollment: 4, studentCount: 1, memberships: [{ userId: me }] },
    ],
    listGroupSets: async () => [],
    listAttendance: async () => [{ status: 'Present', date: end }],
    listTopLevelContents: async () => [item('_4_1')],
    getStream: async () => ({
      sv_streamEntries: [{ se_courseId: courseId, se_timestamp: Date.parse(end), se_provider: 'content' }],
    }),
    listCalendarItems: async () => ['_8_1', '_18_1'].map((id) => ({ id, startDate: start, endDate: end })),
    listTodo: async () => [columnId, '_15_1'].map((id) => ({ column: { ...column, id }, dueDate: start })),
    listDueDateExceptions: async () => [{ columnId, dueDate: end }],
    walkContents: async () => [item('_4_1'), item('_5_1')],
    getContent: async (_c: string, id: string) => item(id),
    listAttachments: async () => [{ id: '_14_1', fileName: 'Lab.pdf', size: 2048 }],
    listGrades: async () => [grade],
    getColumnGrades: async () => [grade],
    getFinalGradeColumn: async () => column,
    listGradeColumns: async () => [
      column,
      { id: '_15_1', dueDate: end, contentId: '_41_1', hasRubricAssociations: false },
    ],
    getGradeSchema: async () => ({ symbols: [{ text: 'A', lowerBound: 90 }] }),
    listGradeAttempts: async () => [{ id: '_19_1' }, { id: '_20_1' }],
    readAttempts: async () => ({ handedIn: [], draft: { id: '_19_1' }, unreadable: 0 }),
    getAttempt: async (_c: string, id: string) => ({
      id,
      status: 'NEEDS_GRADING',
      attemptDate: id === '_19_1' ? start : end,
      feedbackToUser: { rawText: 'Revisar fuentes' },
      studentSubmissionFiles: [{ fileName: 'Lab.pdf', fileSize: 2048 }],
      attemptReceipt: { receiptId: id === '_19_1' ? 'previous' : 'sample-receipt', submissionDate: end },
    }),
    getSubmissionServices: async () => [
      { displayName: 'Service', capabilities: { OriginalityReport: { enabled: true } } },
    ],
    listCourseAnnouncements: async () => [
      { id: '_22_1', title: 'Lab', createdDate: start, modifiedDate: end, endDateRestriction: end },
    ],
    listConversations: async () => [{ id: '_23_1', subject: 'Lab', unreadCount: 2, modifiedDate: end }],
    listForumMessages: async () => [thread, { ...thread, id: '_25_1', replyCount: 0, isAnonymous: true }],
    listForumReplies: async () => [{ ...thread, id: '_27_1', createdDate: end }],
  };
}
const reports = Object.values(packs).flat();
test('every new tool is callable over SDK, returns evidence and handles denial', async (t) => {
  const good = tenant();
  let deny = false;
  const denied = new Proxy(good, {
    get(obj, k, receiver) {
      if (k === 'then' || k === 'http' || k === 'selfId' || k === 'config') return Reflect.get(obj, k, receiver);
      return async () => {
        throw new BlackboardError('FORBIDDEN', 'never-disclose');
      };
    },
  });
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerReports(server, async () => (deny ? denied : good) as unknown as BlackboardClient);
  const client = new Client({ name: 'student-contract', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(remote);
  await client.connect(local);
  const listed = (await client.listTools()).tools;
  assert.equal(listed.length, 54);
  assert.equal(new Set(reports.map((r) => r.description)).size, 54);
  for (const r of reports)
    await t.test(r.name, async () => {
      const tool = listed.find((v) => v.name === r.name)!;
      assert.equal(tool.annotations?.readOnlyHint, true);
      const args = { ...r.example, limit: 1, refresh: true };
      deny = false;
      const invalid = await client.callTool({ name: r.name, arguments: { ...args, unsupported: true } });
      assert.equal(invalid.isError, true);
      const reply = await client.callTool({ name: r.name, arguments: args });
      assert.equal(!!reply.isError, false, JSON.stringify(reply.content));
      const data = reply.structuredContent as {
        items: object[];
        sources: object[];
        status: string;
        nextOffset: number | null;
      };
      assert.equal(data.items.length, 1, JSON.stringify(data));
      assert.ok(data.sources.length > 0);
      assert.equal(data.status, 'ok', JSON.stringify(data));
      assert.doesNotMatch(JSON.stringify(reply), /never-disclose|_99_1/);
      if (data.nextOffset) {
        const more = await client.callTool({
          name: r.name,
          arguments: { ...args, offset: data.nextOffset, refresh: false },
        });
        assert.equal((more.structuredContent as { cache: { hit: boolean } }).cache.hit, true);
      }
      deny = true;
      const blocked = await client.callTool({ name: r.name, arguments: args });
      assert.equal(blocked.isError, true);
      assert.equal((blocked.structuredContent as { status: string }).status, 'unavailable');
      assert.doesNotMatch(JSON.stringify(blocked), /never-disclose/);
    });
});

test('sources are independent, calendar failure never implies all day is free', async () => {
  const c = tenant();
  c.listCalendarItems = async () => {
    throw new BlackboardError('NETWORK', 'offline');
  };
  const call = (name: string) => {
    const r = reports.find((r) => r.name === name)!;
    return r.execute(c as unknown as BlackboardClient, r.example);
  };
  const agenda = (await call('bb_local_agenda')).structuredContent;
  assert.equal(agenda.status, 'partial');
  assert.equal(agenda.items.length, 2);
  assert.equal(agenda.items[0]?.local, '2026-03-02 05:00:00');
  const windows = (await call('bb_study_windows')).structuredContent;
  assert.equal(windows.status, 'unavailable');
  assert.equal(windows.items.length, 0);
});

test('compare, time-zone transitions, anonymous posts, draft and zero are preserved', async () => {
  const c = tenant();
  const query = async (name: string, overrides: Record<string, unknown> = {}) => {
    const r = reports.find((r) => r.name === name)!;
    return (await r.execute(c as unknown as BlackboardClient, { ...r.example, ...overrides, refresh: true }))
      .structuredContent;
  };
  assert.equal((await query('bb_grade_changes')).items[0]?.delta, 1);
  assert.equal((await query('bb_forum_participation')).items.length, 2);
  assert.equal((await query('bb_submission_file_check')).items[0]?.sizeMatches, true);
  assert.equal((await query('bb_work_review')).items[0]?.reason, 'draft');
  assert.equal((await query('bb_receipt_lookup', { receipt: 'absent' })).items.length, 0);
  c.listGrades = async () => [{ ...grade, effectiveScore: 0 }];
  assert.equal((await query('bb_grade_changes')).items[0]?.current, 0);
  c.listGrades = async () => [{ ...grade, column: { ...column, gradesReleased: false } }];
  assert.equal((await query('bb_grade_changes')).items[0]?.current, null);
  c.listCalendarItems = async () => [];
  c.listTodo = async () => ['06:30', '07:30'].map((time) => ({ column, dueDate: '2026-03-08T' + time + ':00Z' }));
  const agenda = await query('bb_local_agenda', { zone: 'America/New_York', until: '2026-03-09T00:00:00Z' });
  assert.deepEqual(
    agenda.items.map((e) => e.local),
    ['2026-03-08 01:30:00', '2026-03-08 03:30:00'],
  );
});
