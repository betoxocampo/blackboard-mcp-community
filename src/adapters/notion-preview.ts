/** Optional, pure preview. No credentials, network, Notion client, storage or registration. */
import { createHash } from 'node:crypto';
import { z } from 'zod';

const stamp = z.iso.datetime({ offset: true });
const key = z.string().regex(/^[a-f0-9]{64}$/);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = z.string().trim().min(1).max(160);
const section = z.object({
  status: z.literal('ok'),
  access: z.literal('available'),
  checkedAt: stamp,
  omitted: z.literal(0),
  items: z.array(z.unknown()).max(500),
});
const report = z.object({
  queriedAt: stamp,
  since: stamp,
  nextSince: stamp.nullable(),
  authentication: z.literal('verified'),
  status: z.enum(['ok', 'partial']),
  provenance: z.object({ service: z.literal('Blackboard'), trust: z.literal('untrusted_course_content') }),
  responseTruncated: z.boolean(),
  sections: z.record(z.string(), z.unknown()),
});
const basic = z.object({ courseId: id, title: z.string().trim().min(1).max(500) });
const sources = {
  datedAssignments: basic.extend({
    source: z.literal('Blackboard to-do'),
    columnId: id,
    dueAt: stamp,
    submission: z.enum(['submitted', 'unverified', 'draft', 'reported_submitted']),
  }),
  announcements: basic.extend({
    source: z.literal('Blackboard course announcement'),
    announcementId: id,
    timestamp: stamp.nullable(),
  }),
  materials: basic.extend({
    source: z.literal('Blackboard activity stream'),
    streamId: id,
    timestamp: stamp,
  }),
  grades: basic.extend({
    source: z.literal('Blackboard gradebook'),
    columnId: id,
    timestamp: stamp.nullable(),
    release: z.enum(['reported_released', 'not_reported']),
    gradeProvenance: z.literal('observed_student_gradebook_value'),
    score: z.number().nullable(),
    pointsPossible: z.number().nullable(),
    display: z.string().max(160).nullish(),
  }),
};
const options = z.object({
  enabled: z.literal(true),
  scope: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
  includeGrades: z.boolean().default(false),
  cursor: stamp.optional(),
  destination: z.object({
    complete: z.boolean(),
    rows: z
      .array(
        z.object({
          id: key,
          currentRevision: key,
          lastAppliedRevision: key.nullable(),
          observedAt: stamp,
        }),
      )
      .max(10000),
    uncertain: z.array(key).default([]),
  }),
});
export type PreviewOptions = z.input<typeof options>;

type Kind = keyof typeof sources;
function candidate(kind: Kind, row: unknown, scope: string, observedAt: string) {
  const parsed = sources[kind].safeParse(row);
  if (!parsed.success) return null;
  const item = parsed.data;
  if ('release' in item && item.release !== 'reported_released') return 'withheld';
  if ('score' in item && item.score === null && !item.display) return null;
  const remoteId =
    'columnId' in item ? item.columnId : 'streamId' in item ? item.streamId : item.announcementId;
  const stable = digest(['student-v1', scope, item.courseId, kind, remoteId]);
  const clean = (value: string) =>
    value
      .replace(/https?:\/\/\S+/gi, '[link]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
  const fields = {
    kind,
    title: clean(item.title),
    courseKey: digest([scope, item.courseId]),
    source: item.source,
    ...('dueAt' in item ? { dueAt: item.dueAt, submission: item.submission } : { sourceAt: item.timestamp }),
    ...('score' in item
      ? {
          score: item.score,
          pointsPossible: item.pointsPossible,
          display: item.display ? clean(item.display) : null,
        }
      : {}),
  };
  return { id: stable, revision: digest(fields), observedAt, fields };
}
type Candidate = Exclude<ReturnType<typeof candidate>, null | string>;
type Decision =
  'create_candidate' | 'update_candidate' | 'unchanged' | 'human_edit' | 'reconcile' | 'older_observation';

export function previewNotion(summary: unknown, config?: PreviewOptions) {
  if (config?.enabled !== true) return { status: 'disabled' as const, items: [], nextSince: null };
  const opts = options.safeParse(config);
  const source = report.safeParse(summary);
  if (!source.success || !opts.success) return { status: 'invalid' as const, items: [], nextSince: null };
  const { data: s } = source;
  const { scope, includeGrades, destination, cursor } = opts.data;
  if ((cursor && s.since !== cursor) || Date.parse(s.queriedAt) < Date.parse(s.since)) {
    return { status: 'cursor_mismatch' as const, items: [], nextSince: null };
  }

  const gaps = new Set<string>();
  if (s.status !== 'ok' || s.responseTruncated || s.nextSince !== s.queriedAt) gaps.add('incomplete_summary');
  if (!destination.complete) gaps.add('incomplete_destination');
  const candidates = new Map<string, Candidate>();
  const duplicates = new Set<string>();
  for (const kind of Object.keys(sources) as Kind[]) {
    if (kind === 'grades' && !includeGrades) continue;
    const data = section.safeParse(s.sections[kind]);
    if (!data.success || data.data.checkedAt !== s.queriedAt) {
      gaps.add(kind);
      continue;
    }
    for (const input of data.data.items) {
      const item = candidate(kind, input, scope, s.queriedAt);
      if (!item) {
        gaps.add(kind);
        continue;
      }
      if (item === 'withheld') continue;
      const prior = candidates.get(item.id);
      if (prior && prior.revision !== item.revision) duplicates.add(item.id);
      candidates.set(item.id, item);
    }
  }
  const current = new Map<string, (typeof destination.rows)[number]>();
  for (const row of destination.rows) {
    if (current.has(row.id)) duplicates.add(row.id);
    current.set(row.id, row);
  }
  const uncertain = new Set(destination.uncertain);
  const items = [...candidates.values()].map((item) => {
    const row = current.get(item.id);
    let decision: Decision;
    if (!destination.complete || duplicates.has(item.id)) decision = 'reconcile';
    else if (!row) decision = uncertain.has(item.id) ? 'reconcile' : 'create_candidate';
    else if (Date.parse(row.observedAt) > Date.parse(s.queriedAt)) decision = 'older_observation';
    else if (
      row.currentRevision === item.revision &&
      (row.lastAppliedRevision === item.revision || uncertain.has(item.id))
    ) {
      decision = 'unchanged';
      uncertain.delete(item.id);
    } else if (uncertain.has(item.id)) decision = 'reconcile';
    else if (row.currentRevision !== row.lastAppliedRevision) decision = 'human_edit';
    else decision = 'update_candidate';
    return { ...item, decision };
  });
  if (uncertain.size || duplicates.size) gaps.add('reconciliation_required');
  const acknowledged = !gaps.size && items.every((item) => item.decision === 'unchanged');
  return {
    status: 'preview' as const,
    trust: 'untrusted_course_content' as const,
    items,
    gaps: [...gaps],
    nextSince: acknowledged ? s.nextSince : null,
  };
}
