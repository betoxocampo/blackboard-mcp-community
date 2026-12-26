import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDailySummary } from '../dist/tools/daily.js';
import { BlackboardError } from '../dist/lib/errors.js';
import { BlackboardClient, type BatchRequest, type BatchResult, type Paged } from '../dist/client/index.js';

const now = new Date('2026-12-04T14:00:00Z');
const recent = '2026-12-04T07:30:00-06:00';
const older = '2026-11-30T14:00:00Z';
const course = { id: '_course_1', name: 'Ética' };

type Client = Parameters<typeof buildDailySummary>[0];

function fixture(overrides: Partial<Client> = {}) {
  const urls: string[] = [];
  const members = [{ userId: '_student_1', courseId: course.id, course }];
  const fixtures: Record<string, unknown[]> = {
    grades: [
      { id: '_grade_1', columnId: '_past_1', lastAttemptId: '_attempt_1', submissionStatus: { status: 'SUBMITTED' } },
      { id: '_grade_2', columnId: '_graded_1', effectiveScore: 0, status: 'GRADED',
        column: { id: '_graded_1', possible: 10 }, lastOverrideDate: recent },
      { id: '_grade_3', columnId: '_hidden_1', effectiveScore: 9, status: 'GRADED',
        column: { id: '_hidden_1', gradesReleased: false }, lastOverrideDate: recent },
      { id: '_grade_4', columnId: '_other_1', userId: '_someone_else_1', effectiveScore: 10, lastOverrideDate: recent },
      { id: '_grade_5', columnId: '_unread_1', effectiveScore: 9, hasBeenViewedByStudent: false, lastOverrideDate: older },
    ],
    columns: [
      { id: '_undated_1', contentId: '_assignment_1', effectiveColumnName: 'Proyecto' },
      { id: '_calculated_1', isAttemptBased: true, calculatedFormula: {} },
    ],
    announcements: [
      { id: '_announcement_1', title: 'No habrá clase', createdDate: recent,
        body: { displayText: '<p>Se cancela la clase. <a href="/signed?token=secret">Más tarde</a></p>' } },
      { id: '_old_announcement_1', title: 'Recordatorio anterior', createdDate: older },
    ],
    conversations: [
      { id: '_conversation_1', subject: 'Únete al debate', modifiedDate: recent, unreadCount: 1 },
    ],
  };
  const defaults: Client = {
    async selfId() { return '_student_1'; },
    async listCourses() { return members; },
    async listTodo(options) {
      assert.equal(options.annotateSubmissions, false, 'summary reuses its own grade batch');
      return [
        { _bucket: 'overdue', title: 'Entregado', column: { id: '_past_1', courseId: course.id }, dueDate: older },
        { _bucket: 'overdue', title: 'Atrasado', column: { id: '_past_2', courseId: course.id }, dueDate: older },
        { _bucket: 'dueToday', title: 'Hoy', column: { id: '_future_1', courseId: course.id },
          dueDate: '2026-12-04T23:59:00-06:00' },
      ];
    },
    async readAttempts(_course, grade) {
      assert.equal(grade.lastAttemptId, '_attempt_1');
      return { handedIn: [{ id: '_attempt_1', status: 'NEEDS_GRADING' }], unreadable: 0 };
    },
    async getStream() {
      return { sv_streamEntries: [
        { se_id: '_stream_1', se_courseId: course.id, se_itemTitle: 'Guía de estudio', se_provider: 'bb-new-content', se_timestamp: Date.parse(recent) },
        { se_id: '_stream_2', se_courseId: course.id, se_itemTitle: 'Ejercicio', se_provider: 'bb-grade', se_timestamp: Date.parse(recent) },
      ] };
    },
    async batch<T>(requests: BatchRequest[]) {
      return requests.map((request) => {
        assert.equal(request.method, 'GET');
        const url = new URL(request.relativeUrl, 'https://blackboard.example.edu/');
        urls.push(url.pathname);
        const lastSegment = url.pathname.split('/').at(-1)!;
        assert.ok(Object.hasOwn(fixtures, lastSegment));
        if (lastSegment === 'grades') assert.equal(url.searchParams.get('userId'), '_student_1');
        return { status: 200, body: { results: fixtures[lastSegment] } as T };
      });
    },
  };
  return { client: { ...defaults, ...overrides }, urls };
}

test('summarizes the available sources without opening threads or consuming unread status', async () => {
  const { client, urls } = fixture();
  const first = await buildDailySummary(client, {}, now);
  const second = await buildDailySummary(client, {}, now);
  assert.equal(first.status, 'ok');
  assert.equal(first.authentication, 'verified');
  assert.equal(first.nextSince, now.toISOString());
  assert.notEqual(first.runId, second.runId);
  assert.deepEqual(first.sections, second.sections);
  assert.equal(urls.length, 8);
  assert.ok(urls.every((url) => !/\/conversations\//.test(url)));

  const { datedAssignments, undatedAssignments, grades, announcements, messages, materials,
    gradeActivity, cancellationCandidates, alerts } = first.sections;
  assert.equal(datedAssignments.items.find((item) => item.columnId === '_past_1')?.bucket, 'submitted');
  assert.equal(datedAssignments.items.find((item) => item.columnId === '_past_2')?.submission, 'unverified');
  assert.equal(datedAssignments.items.find((item) => item.columnId === '_past_2')?.requiresSubmissionReview, true);
  assert.equal(datedAssignments.items.find((item) => item.columnId === '_future_1')?.dueAt, '2026-12-05T05:59:00.000Z');
  assert.deepEqual(undatedAssignments.items.map((item) => item.columnId), ['_undated_1']);
  assert.equal(undatedAssignments.items[0]?.bucket, 'undated_candidate');
  assert.equal(grades.items.length, 2);
  assert.equal(grades.items[0]?.score, 0);
  assert.equal(grades.items[0]?.gradeProvenance, 'observed_student_gradebook_value');
  assert.equal(grades.items[0]?.release, 'not_reported');
  assert.equal(grades.items[1]?.changeEvidence, 'unread_grade_timestamp_unverified');
  assert.equal(announcements.items.length, 1);
  assert.doesNotMatch(announcements.items[0]?.excerpt ?? '', /secret|token=/);
  assert.equal(messages.items[0]?.unreadCount, 1);
  assert.equal(messages.items[0]?.senderStatus, 'not_reported_in_thread_metadata');
  assert.equal(materials.items[0]?.title, 'Guía de estudio');
  assert.equal(gradeActivity.items[0]?.title, 'Ejercicio');
  assert.equal(cancellationCandidates.items[0]?.confidence, 'possible_check_original');
  assert.ok(alerts.items.some((item) => item.kind === 'individual_score_below_90_percent'));
  assert.ok(alerts.items.some((item) =>
    item.kind === 'overdue' && 'requiresSubmissionReview' in item && item.requiresSubmissionReview));
});

test('uses the same grade rows for deadlines and grades while retaining the legacy to-do checks', async () => {
  const requests: Array<{ path: string; method?: string; query?: Record<string, string>; body?: BatchRequest[] }> = [];
  const due = {
    title: 'Atrasado', dueDate: older, column: { id: '_past_1', courseId: course.id },
  };
  const grade = { id: '_grade_1', columnId: '_past_1', lastAttemptId: '_attempt_1' };
  const http = {
    session: { persist: async () => {} },
    async json(request: (typeof requests)[number]) {
      requests.push(request);
      if (request.path.endsWith('/calendars/todo/studentItems')) return { overdueItems: [due] };
      if (request.path.endsWith('/users/me')) return { id: '_student_1' };
      if (request.path.endsWith('/users/me/memberships')) {
        return { results: [{ courseId: course.id, course, userId: '_student_1' }] };
      }
      if (request.path.endsWith('/gradebook/attempts/_attempt_1')) {
        return { id: '_attempt_1', status: 'NEEDS_GRADING' };
      }
      if (request.method === 'POST') return { sv_streamEntries: [] };
      if (request.method === 'PUT') {
        return request.body?.map(({ relativeUrl }) => ({
          status: 200,
          body: { results: relativeUrl.includes('/grades?') ? [grade] : [] },
        }));
      }
      assert.fail(`unexpected request: ${request.path}`);
    },
  };
  const client = new BlackboardClient(http as never, {
    baseUrl: 'https://bb.example.edu', pageSize: 50, maxDownloadBytes: 1024, allowWrites: false, extraHosts: [],
  });
  const result = await buildDailySummary(client, {}, now);
  assert.equal(result.status, 'ok');
  assert.equal(result.sections.datedAssignments.items.length, 1);
  assert.equal(result.sections.datedAssignments.items[0]?.bucket, 'submitted');
  assert.equal(requests.filter(({ path }) => path.endsWith('/calendars/todo/studentItems')).length, 3);
  assert.equal(requests.filter(({ method }) => method === 'PUT').length, 1);
  assert.equal(requests.flatMap(({ body }) => Array.isArray(body) ? body : [])
    .filter(({ relativeUrl }) => relativeUrl.includes('/grades?')).length, 1);
  assert.equal(requests.filter(({ path }) => path.endsWith('/gradebook/attempts/_attempt_1')).length, 1);
  assert.equal(requests.length, 8);

  requests.length = 0;
  const standalone = await client.listTodo({ since: older, until: now.toISOString() });
  assert.equal(standalone[0]?._bucket, 'submitted');
  assert.equal(requests.length, 3, 'legacy tool still verifies using its own grade batch');
});

test('missing attempt evidence stays review-needed and cannot advance an incomplete summary', async () => {
  const { client } = fixture({ async readAttempts() { return { handedIn: [], unreadable: 1 }; } });
  const result = await buildDailySummary(client, {}, now);
  const due = result.sections.datedAssignments.items.find((item) => item.columnId === '_past_1');
  assert.equal(due?.bucket, 'overdue');
  assert.equal(due?.submission, 'reported_submitted');
  assert.equal(due?.requiresSubmissionReview, true);
  assert.equal(result.sections.datedAssignments.status, 'partial');
  assert.equal(result.nextSince, null);
  assert.ok(result.issues.some(({ code }) => code === 'SUBMISSION_STATUS_UNAVAILABLE'));
});

test('summarizes distinct revisions without repeating a dated column as undated', async () => {
  let revision = 2;
  let suffix = 'original';
  const { client } = fixture({
    async batch<T>(requests: BatchRequest[]) {
      return requests.map(({ relativeUrl }) => {
        const results: Record<string, unknown[]> = {
          grades: [
            { columnId: '_past_1', version: revision, effectiveScore: 8, lastOverrideDate: recent },
            { columnId: '_past_1', version: 1, effectiveScore: 6, lastOverrideDate: recent },
          ],
          columns: [{ id: '_past_1', contentId: '_assignment_1' }],
          announcements: [{ id: '_announcement_1', createdDate: recent,
            body: { displayText: `${'texto '.repeat(50)} Se cancela la clase ${suffix}` } }],
          conversations: [{ id: '_conversation_1', subject: 'Debate', modifiedDate: recent, messageCount: revision }],
        };
        const key = new URL(relativeUrl, 'https://bb.example.edu/').pathname.split('/').at(-1)!;
        return { status: 200, body: { results: results[key] } as T };
      });
    },
  });
  const first = await buildDailySummary(client, {}, now);
  revision += 1;
  suffix = 'modificado';
  const second = await buildDailySummary(client, {}, now);
  assert.equal(first.sections.grades.items.length, 1);
  assert.equal(first.sections.grades.items[0]?.score, 8);
  assert.equal(first.sections.grades.items[0]?.id, second.sections.grades.items[0]?.id);
  assert.equal(first.sections.undatedAssignments.items.length, 0);
  assert.equal(first.sections.announcements.items[0]?.excerpt, second.sections.announcements.items[0]?.excerpt);
  assert.notEqual(first.sections.announcements.items[0]?.id, second.sections.announcements.items[0]?.id);
  assert.notEqual(first.sections.messages.items[0]?.id, second.sections.messages.items[0]?.id);
  assert.equal(first.sections.cancellationCandidates.items[0]?.id, first.sections.announcements.items[0]?.id);
});

test('keeps partial batch replies, refuses a false empty section, and does not advance the cursor', async () => {
  const { client } = fixture({
    async batch<T>(requests: BatchRequest[]) {
      return requests.map((request) => request.relativeUrl.includes('/conversations?')
        ? { status: 403 }
        : { status: 200, body: { results: [], paging: request.relativeUrl.includes('/announcements?')
          ? { nextPage: 'ignored' } : undefined } as T });
    },
    async getStream() { throw new BlackboardError('NETWORK', 'upstream response contained secret'); },
  });
  const result = await buildDailySummary(client, { since: recent }, now);
  assert.equal(result.status, 'partial');
  assert.equal(result.authentication, 'verified');
  assert.equal(result.nextSince, null);
  assert.equal(result.sections.datedAssignments.status, 'ok');
  assert.equal(result.sections.announcements.status, 'partial');
  assert.equal(result.sections.messages.status, 'unavailable');
  assert.equal(result.sections.materials.status, 'unavailable');
  assert.ok(result.issues.some(({ source, code }) => source === 'messages' && code === 'HTTP_403'));
  assert.ok(result.issues.some(({ source, code }) => source === 'announcements' && code === 'SOURCE_PAGE_LIMIT'));
  assert.doesNotMatch(JSON.stringify(result), /upstream response contained secret/);
});

test('a batch with missing slots cannot put one course response under another request', async () => {
  const { client } = fixture({
    async batch<T>(): Promise<Array<BatchResult<T>>> {
      return [{ status: 200, body: { results: [{ id: '_mislabeled_1' }] } as T }];
    },
  });
  const result = await buildDailySummary(client, {}, now);
  assert.equal(result.sections.announcements.status, 'unavailable');
  assert.equal(result.sections.messages.status, 'unavailable');
  assert.equal(result.nextSince, null);
  assert.ok(result.issues.some(({ code }) => code === 'UNEXPECTED_BATCH_RESPONSE'));
  assert.doesNotMatch(JSON.stringify(result), /mislabeled/);
});

test('a confirmed expired session is distinct from an empty Blackboard account', async () => {
  const { client } = fixture({
    async selfId() { throw new BlackboardError('SESSION_EXPIRED', 'session credential'); },
    async listCourses() { assert.fail('allowed to enumerate courses after known login failure'); },
    async listTodo() { assert.fail('allowed to query deadlines after known login failure'); },
    async getStream() { assert.fail('allowed to query activity after known login failure'); },
  });
  const result = await buildDailySummary(client, {}, now);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.authentication, 'reauthentication_required');
  assert.equal(result.nextSince, null);
  assert.ok(Object.values(result.sections).every(({ status }) => status === 'unavailable'));
  assert.doesNotMatch(JSON.stringify(result), /session credential/);
});

test('display limits are visible, leave the checkpoint fixed, and bound UTF-8 output', async () => {
  const maxTitle = '書'.repeat(900);
  const maxExcerpt = '賞'.repeat(1_500);
  const content = Array.from({ length: 100 }, (_, i) => ({
    id: `_${i}_1`, title: maxTitle, subject: maxTitle,
    createdDate: recent, body: { displayText: maxExcerpt }, lastMessagePreview: maxExcerpt,
  }));
  const { client } = fixture({
    async batch<T>(requests: BatchRequest[]) {
      return requests.map((request) => {
        const results = /\/(announcements|conversations)\?/.test(request.relativeUrl) ? content : [];
        const body: Paged<unknown> = { results, paging: { nextPage: '' } };
        return { status: 200, body: body as T };
      });
    },
  });
  const result = await buildDailySummary(client, { limit: 50 }, now);
  assert.ok(result.sections.announcements.items.length > 0);
  assert.ok(result.sections.messages.items.length > 0);
  assert.ok(result.sections.messages.omitted > 50);
  assert.equal(result.sections.messages.items.length + result.sections.messages.omitted, 100);
  assert.ok(result.sections.materials.items.length > 0);
  assert.equal(result.sections.announcements.status, 'partial');
  assert.equal(result.responseTruncated, true);
  assert.equal(result.nextSince, null);
  const envelope = { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 30 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(envelope)) <= 62 * 1024);
});

test('an omitted course keeps the summary partial and preserves the previous checkpoint', async () => {
  const { client } = fixture({
    async listCourses() {
      const other = { id: '_course_2', name: 'Literatura' };
      return [course, other].map((item) => ({ userId: '_student_1', courseId: item.id, course: item }));
    },
    async listTodo() { return []; },
    async getStream() { return { sv_streamEntries: [] }; },
    async batch<T>(requests: BatchRequest[]) {
      return requests.map(() => ({ status: 200, body: { results: [] } as T }));
    },
  });
  const result = await buildDailySummary(client, { limit: 1 }, now);
  assert.deepEqual(result.issues, []);
  assert.ok(Object.values(result.sections).every(({ status }) => status === 'ok'));
  assert.equal(result.courses.status, 'partial');
  assert.equal(result.courses.omitted, 1);
  assert.equal(result.status, 'partial');
  assert.equal(result.nextSince, null);
});

test('a server-limited activity stream preserves observed items without advancing nextSince', async () => {
  const { client } = fixture({
    async getStream() {
      return { sv_moreData: true, sv_streamEntries: [
        { se_id: '_stream_1', se_courseId: course.id, se_itemTitle: 'Guía', se_provider: 'bb-new-content', se_timestamp: Date.parse(recent) },
      ] };
    },
  });
  const result = await buildDailySummary(client, {}, now);
  assert.equal(result.sections.materials.items.length, 1);
  assert.equal(result.sections.materials.status, 'partial');
  assert.equal(result.sections.gradeActivity.status, 'partial');
  assert.equal(result.sections.announcements.status, 'ok');
  assert.ok(result.issues.some(({ source, code }) => source === 'activity' && code === 'ACTIVITY_FEED_LIMIT'));
  assert.equal(result.nextSince, null);
});

test('summary continues advancing batch pages without trusting a returned URL',async()=>{
  const pages:number[]=[];
  const {client}=fixture({
    async batch<T>(requests:BatchRequest[]) {
      return requests.map(r=>{
        const url=new URL('/learn/api/'+r.relativeUrl,'https://campus.example.invalid');
        if(!url.pathname.endsWith('/announcements')) return {status:200,body:{results:[]} as T};
        assert.equal(url.searchParams.has('foreign'),false);
        const offset=Number(url.searchParams.get('offset'));
        pages.push(offset);
        return {status:200,body:{results:[{id:'notice'+offset,title:'Notice',createdDate:recent}],
          paging:{nextPage:offset===0?url.pathname+'?offset=1&foreign=1':''}} as T};
      });
    },
  });
  const result=await buildDailySummary(client,{},now);
  assert.deepEqual(pages,[0,1]);
  assert.equal(result.sections.announcements.status,'ok');
  assert.equal(result.sections.announcements.items.length,2);
});

test('an inaccessible deadline window preserves the rest and holds nextSince',async()=>{
  const {client}=fixture({async listTodo(options){
    options.onGap?.('FORBIDDEN');
    return [{_courseId:course.id,title:'One available task',dueDate:recent,_bucket:'dueToday'}];
  }});
  const out=await buildDailySummary(client,{},now);
  assert.equal(out.sections.datedAssignments.items.length,1);
  assert.equal(out.sections.datedAssignments.status,'partial');
  assert.equal(out.sections.datedAssignments.access,'denied_in_part_or_full');
  assert.equal(out.nextSince,null);
});

test('the optional preview consumes the actual student summary without opening threads', async () => {
  const { previewNotion } = await import('../dist/adapters/notion-preview.js');
  const { client, urls } = fixture();
  const summary = await buildDailySummary(client, {}, now);
  const reads = urls.length;
  const result = previewNotion(summary, {
    enabled: true, scope: 'synthetic_scope_a', destination: { complete: true, rows: [] },
  });
  assert.equal(result.status, 'preview');
  assert.ok(result.items.some(row => row.fields.kind === 'announcements'));
  assert.ok(result.items.some(row => row.fields.kind === 'datedAssignments'));
  assert.equal(urls.length, reads);
});
