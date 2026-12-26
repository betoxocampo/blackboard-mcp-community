import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewNotion, type PreviewOptions } from '../dist/adapters/notion-preview.js';

const now = '2026-06-20T17:00:00.000Z';
const since = '2026-06-19T17:00:00.000Z';
const task = {
  source: 'Blackboard to-do',
  title: 'Project',
  courseId: '_3_1',
  columnId: '_4_1',
  submission: 'unverified',
  dueAt: now,
};
const part = (items: unknown[] = []) => ({
  status: 'ok',
  access: 'available',
  omitted: 0,
  checkedAt: now,
  items,
});
function summary() {
  return {
    authentication: 'verified',
    status: 'ok',
    queriedAt: now,
    nextSince: now,
    since,
    responseTruncated: false,
    provenance: { service: 'Blackboard', trust: 'untrusted_course_content' },
    sections: {
      datedAssignments: part([task, task]),
      materials: part(),
      announcements: part(),
      grades: part(),
    },
  };
}
const config: PreviewOptions = {
  enabled: true,
  scope: 'synthetic_scope_a',
  destination: { complete: true, rows: [] },
};
function preview(data = summary(), opts = config) {
  const result = previewNotion(data, opts);
  assert.equal(result.status, 'preview');
  return result;
}
const item = preview().items[0]!;
const record = {
  id: item.id,
  currentRevision: item.revision,
  lastAppliedRevision: item.revision,
  observedAt: now,
};
const destination = { complete: true, rows: [record] };
test('preview is opt-in and refuses invalid provenance, failed authentication or skipped windows', () => {
  assert.equal(previewNotion(summary()).status, 'disabled');
  assert.equal(previewNotion({ ...summary(), authentication: 'unknown' }, config).status, 'invalid');
  assert.equal(previewNotion({ ...summary(), provenance: {} }, config).status, 'invalid');
  assert.equal(previewNotion(summary(), { ...config, cursor: now }).status, 'cursor_mismatch');
});
test('stable scoped IDs and a revision preserve a changed deadline and human edits', () => {
  const batch = preview();
  assert.equal(batch.items.length, 1);
  assert.equal(item.decision, 'create_candidate');
  assert.equal(batch.nextSince, null);
  assert.notEqual(preview(summary(), { ...config, scope: 'synthetic_scope_b' }).items[0]?.id, item.id);
  const change = summary();
  change.sections.datedAssignments = part([{ ...task, dueAt: since, title: 'Changed' }]);
  const result = preview(change, { ...config, destination }).items[0]!;
  assert.equal(result.id, item.id);
  assert.notEqual(result.revision, item.revision);
  assert.equal(result.decision, 'update_candidate');
  const edited = { ...record, currentRevision: 'a'.repeat(64) };
  const conflict = preview(change, { ...config, destination: { ...destination, rows: [edited] } });
  assert.equal(conflict.items[0]?.decision, 'human_edit');
  assert.equal(conflict.nextSince, null);
});
test('retry after lost response requires read-back and only an exact match advances the cursor', () => {
  const options = { ...config, destination: { ...config.destination, uncertain: [item.id] } };
  assert.equal(preview(summary(), options).items[0]?.decision, 'reconcile');
  const seen = preview(summary(), { ...options, destination: { ...options.destination, rows: [record] } });
  assert.equal(seen.items[0]?.decision, 'unchanged');
  assert.equal(seen.nextSince, now);
  const next = '2026-06-21T17:00:00.000Z';
  const incremental = { ...summary(), queriedAt: next, nextSince: next, since: now };
  for (const p of Object.values(incremental.sections)) {
    p.checkedAt = next;
    p.items = [];
  }
  const absence = preview(incremental, { ...config, destination, cursor: now });
  assert.deepEqual(absence.items, []);
  assert.equal(absence.nextSince, next);
});
test('incomplete destination, duplicated key and unreadable sections never establish absence', () => {
  for (const dest of [
    { complete: false, rows: [] },
    { ...destination, rows: [record, record] },
  ]) {
    const plan = preview(summary(), { ...config, destination: dest });
    assert.equal(plan.items[0]?.decision, 'reconcile');
    assert.equal(plan.nextSince, null);
  }
  const data = summary();
  data.sections.datedAssignments.items.push({ ...task, title: 'Competing revision' });
  assert.equal(preview(data).items[0]?.decision, 'reconcile');
  data.sections.datedAssignments.status = 'unavailable';
  const partial = preview(data);
  assert.deepEqual(partial.items, []);
  assert.equal(partial.nextSince, null);
  assert.deepEqual(partial.gaps, ['datedAssignments']);
});
test('allowlist excludes bodies, communications, raw IDs, links and unreleased values', () => {
  const data = summary();
  const row = {
    courseId: '_3_1',
    title: 'Title https://example.invalid/private',
    timestamp: now,
    excerpt: 'private',
  };
  data.sections.announcements = part([
    { ...row, announcementId: '_5_1', source: 'Blackboard course announcement' },
  ]);
  data.sections.materials = part([{ ...row, streamId: '_6_1', source: 'Blackboard activity stream' }]);
  const grade = {
    ...row,
    source: 'Blackboard gradebook',
    columnId: '_7_1',
    score: 0,
    pointsPossible: 10,
    gradeProvenance: 'observed_student_gradebook_value',
    release: 'reported_released',
  };
  data.sections.grades = part([grade, { ...grade, release: 'not_reported', score: 99, columnId: '_8_1' }]);
  assert.equal(preview(data).items.length, 3);
  const result = preview(data, { ...config, includeGrades: true });
  assert.equal(result.items.length, 4);
  assert.match(JSON.stringify(result), /"score":0/);
  assert.doesNotMatch(JSON.stringify(result), /private|_3_1|_7_1|"score":99/);
});
