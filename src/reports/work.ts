import { z } from 'zod';
import { attemptIds, type BbAttempt, type BbGrade } from '../client/index.js';
import { assignmentBriefOf, plainText } from '../lib/brief.js';
import { BlackboardError } from '../lib/errors.js';
import { course, id, match, report, sample, stamp, term, type Query } from './core.js';
import { title } from './marks.js';

const selection = { ...course, columnIds: z.array(id).min(1).max(8) };
const example = { ...sample, columnIds: ['_6_1'] };
const one = { ...course, columnId: id };
const single = { ...sample, columnId: '_6_1' };

function state(a: BbAttempt) {
  if (a.status === 'IN_PROGRESS') return 'draft';
  if (a.attemptReceipt?.receiptId) return 'receipt';
  return /^(SUBMITTED|GRADED|COMPLETED|NEEDS_GRADING)$/.test(a.status ?? '') ? 'submitted' : 'unverified';
}

async function attempts(q: Query, courseId: string, columnIds: string[]) {
  const ids = await q.across([...new Set(columnIds)], async (columnId) => {
    const [grade] = await q.read('own grade/' + columnId, () =>
      q.client.getColumnGrades(courseId, columnId, q.me),
    );
    if (!grade) {
      q.gaps.add('Some selected columns have no visible grade record');
      return [];
    }
    const history = grade.id
      ? await q.read('history/' + columnId, () => q.client.listGradeAttempts(courseId, columnId, grade.id!))
      : [];
    if (!grade.id) q.gaps.add('Only referenced attempts available');
    const found = new Set([...attemptIds(grade), ...history.flatMap((a) => a.id ?? [])]);
    return [...found].map((attemptId) => ({ columnId, grade, attemptId }));
  });
  return q.across(
    ids,
    async ({ columnId, grade, attemptId }) =>
      q.read('attempt/' + attemptId, async () => {
        const attempt = await q.client.getAttempt(courseId, attemptId);
        if (attempt.gradeId && grade.id && attempt.gradeId !== grade.id)
          throw new BlackboardError('FORBIDDEN', 'Attempt belongs to a different grade.');
        return [{ columnId, grade, attempt }];
      }),
    24,
  );
}

async function settings(q: Query, c: string, contentId: string) {
  const [item] = await q.read('assessment/' + contentId, async () => [await q.client.getContent(c, contentId)]);
  if (!item || item.id !== contentId || (item.courseId && item.courseId !== c)) return;
  const b = assignmentBriefOf(item);
  if (!b) {
    q.gaps.add('No deployment settings exposed');
    return;
  }
  return {
    contentId,
    title: b.title,
    attemptLimit: b.attemptsAllowed,
    backtrackingProhibited: b.backtrackingProhibited,
    timer: b.timer,
    timeLimit: b.timeLimit,
    delivery: b.deliveryType,
    password: b.requiresPassword,
    webcam: b.requiresWebcam,
    secureBrowser: b.requiresSecureBrowser,
    lateBlocked: b.lateAttemptsBlocked,
    due: stamp(b.dueDate),
    allowsFiles: b.allowsFiles,
    allowsText: b.allowsText,
    showsScore: b.showsScore,
    showsAnswers: b.showsCorrectAnswers,
  };
}
function hasFeedback(g: BbGrade) {
  return !g.isCorrupt && g.column?.gradesReleased !== false;
}

export const work = [
  report(
    'submission_ledger',
    '¿Qué envíos y borradores constan para estas actividades?',
    'own column grades + attempt history + attempt detail',
    'Reconcile grade references with attempt history across selected columns. Distinguish drafts, receipts and unverified attempts.',
    selection,
    example,
    async (q, a) =>
      (await attempts(q, a.courseId, a.columnIds)).map(({ columnId, attempt: t }) => ({
        columnId,
        attemptId: t.id,
        state: state(t),
        provider: t.status,
        date: stamp(t.attemptDate),
        modified: stamp(t.modifiedDate),
        hasReceipt: !!t.attemptReceipt?.receiptId,
      })),
  ),
  report(
    'receipt_lookup',
    '¿A qué actividad corresponde mi comprobante?',
    'own attempt receipts',
    'Match an exact receipt number across selected columns and report the recorded time, late flag and bytes. No guessed matches.',
    { ...selection, receipt: term },
    { ...example, receipt: 'sample-receipt' },
    async (q, a) =>
      (await attempts(q, a.courseId, a.columnIds)).flatMap(({ columnId, attempt: t }) => {
        const r = t.attemptReceipt;
        return state(t) === 'receipt' && r?.receiptId === a.receipt
          ? [
              {
                columnId,
                attemptId: t.id,
                receipt: r.receiptId,
                submitted: stamp(r.submissionDate),
                late: r.lateSubmission,
                bytes: r.submissionTotalSize,
              },
            ]
          : [];
      }),
  ),
  report(
    'submission_file_check',
    '¿Se registró mi archivo con el tamaño correcto?',
    'own attempt attachment metadata',
    'Compare expected filename and byte length against recorded attempt files. A metadata match is not a checksum.',
    { ...one, filename: term, bytes: z.number().int().nonnegative() },
    { ...single, filename: 'Lab.pdf', bytes: 2048 },
    async (q, a) =>
      (await attempts(q, a.courseId, [a.columnId])).map(({ attempt: t }) => {
        const files = t.studentSubmissionFiles;
        const f = files?.find((f) => f.fileName === a.filename);
        return {
          attemptId: t.id,
          state: state(t),
          namePresent: files ? !!f : null,
          sizeMatches: f?.fileSize == null ? null : f.fileSize === a.bytes,
          fileErrors: t.submissionHasFilePartsWithErrors || f?.hasErrors || null,
        };
      }),
  ),
  report(
    'attempt_comparison',
    '¿Qué cambió entre mis intentos?',
    'own attempt history + attachment metadata',
    'Compare adjacent dated attempts by submission state, text, attachment names and recorded grades when available.',
    one,
    single,
    async (q, a) => {
      const all = await attempts(q, a.courseId, [a.columnId]);
      const rows = all
        .filter((r) => stamp(r.attempt.creationDate ?? r.attempt.attemptDate))
        .sort((x, y) =>
          stamp(x.attempt.creationDate ?? x.attempt.attemptDate)!.localeCompare(
            stamp(y.attempt.creationDate ?? y.attempt.attemptDate)!,
          ),
        );
      if (rows.length < all.length) q.gaps.add('Undated attempts excluded');
      return rows.slice(1).map(({ attempt: t, grade }, i) => {
        const p = rows[i]!.attempt;
        const x = p.displayGrade?.score,
          y = t.displayGrade?.score;
        const names = (r: BbAttempt) => r.studentSubmissionFiles?.map((f) => f.fileName).sort();
        return {
          from: p.id,
          to: t.id,
          prior: state(p),
          current: state(t),
          changedText:
            t.studentSubmission && p.studentSubmission
              ? plainText(t.studentSubmission) !== plainText(p.studentSubmission)
              : null,
          changedFiles: names(p) && names(t) ? JSON.stringify(names(p)) !== JSON.stringify(names(t)) : null,
          pointsDelta: grade.column?.gradesReleased === true && x != null && y != null ? y - x : null,
        };
      });
    },
  ),
  report(
    'feedback_search',
    '¿En cuáles entregas me pidieron revisar las fuentes?',
    'own feedbackToUser',
    'Search instructor feedback to the signed-in student across attempts. Excludes drafts, hidden releases and private notes.',
    { ...selection, query: term },
    { ...example, query: 'fuentes' },
    async (q, a) =>
      (await attempts(q, a.courseId, a.columnIds)).flatMap(({ columnId, attempt: t, grade }) => {
        const feedback = plainText(t.feedbackToUser);
        if (!hasFeedback(grade) || state(t) === 'draft' || state(t) === 'unverified' || !match(a.query, feedback))
          return [];
        return [{ columnId, attemptId: t.id, feedback, gradedAt: stamp(t.attemptLastGradedDate) }];
      }),
  ),
  report(
    'assessment_comparison',
    '¿Qué reglas cambian entre estas evaluaciones?',
    'content deployment settings',
    'Compare visible assessment rules side by side before starting. Missing flags are unknown. No attempt is opened.',
    { ...course, contentIds: z.array(id).min(2).max(6) },
    { ...sample, contentIds: ['_4_1', '_5_1'] },
    async (q, a) => {
      const ids = [...new Set(a.contentIds)];
      const rows = await Promise.all(ids.map((i) => settings(q, a.courseId, i)));
      const keys = Object.keys(rows.find(Boolean) ?? {}) as (keyof NonNullable<(typeof rows)[number]>)[];
      return keys
        .filter((k) => k !== 'contentId')
        .map((k) => {
          const values = rows.map((r, i) => ({ contentId: ids[i], value: r?.[k] ?? null }));
          return {
            rule: k,
            values,
            different: values.some((v) => v.value == null) ? null : new Set(values.map((v) => v.value)).size > 1,
          };
        });
    },
  ),
  report(
    'grading_queue',
    '¿Qué entregas siguen esperando calificación y desde cuándo?',
    'own grades + submitted attempts',
    'Compute waiting time for submitted work explicitly marked NEEDS_GRADING. Uses receipts or attempt timestamps only.',
    selection,
    example,
    async (q, a) =>
      (await attempts(q, a.courseId, a.columnIds)).flatMap(({ columnId, attempt: t }) => {
        if (t.status !== 'NEEDS_GRADING') return [];
        const since = stamp(t.attemptReceipt?.submissionDate ?? t.attemptDate);
        return [
          {
            columnId,
            attemptId: t.id,
            since,
            hours: since ? Math.floor((Date.now() - Date.parse(since)) / 3600000) : null,
          },
        ];
      }),
  ),
  report(
    'originality_policies',
    '¿Cuáles de mis tareas indican revisión de originalidad?',
    'submission services per column',
    'Compare originality service availability, enablement and defaults across columns. Never requests a similarity report.',
    selection,
    example,
    async (q, a) =>
      q.across([...new Set(a.columnIds)], async (columnId) =>
        (await q.read('services/' + columnId, () => q.client.getSubmissionServices(a.courseId, columnId))).map(
          (s) => ({
            columnId,
            service: s.displayName ?? s.uniqueHandle,
            available: s.available ?? null,
            enabled: s.capabilities?.OriginalityReport?.enabled ?? null,
            byDefault: s.capabilities?.OriginalityReport?.default ?? null,
          }),
        ),
      ),
  ),
  report(
    'work_review',
    '¿Qué trabajos merecen revisión antes de dar por cerrado el curso?',
    'activity columns + own records + attempt evidence',
    'Find drafts, missing grade records and uncertain submissions in visible assignment columns. Missing evidence is a review candidate.',
    course,
    sample,
    async (q, a) => {
      const [columns, grades] = await Promise.all([q.columns(a.courseId), q.grades(a.courseId)]);
      const relevant = columns.filter((c) => !c.calculatedFormula && (c.isAttemptBased || c.contentId));
      return q.across(relevant, async (c) => {
        const grade = grades.find((g) => (g.columnId ?? g.column?.id) === c.id);
        if (grade?.isExempt) return [];
        const [r] =
          grade && attemptIds(grade).length
            ? await q.read('attempt evidence/' + c.id, async () => [
                await q.client.readAttempts(a.courseId, grade),
              ])
            : [];
        if (r?.handedIn.length && !r.draft && !r.unreadable) return [];
        return [
          {
            columnId: c.id,
            title: title(c),
            due: stamp(c.dueDate),
            reason: r?.unreadable
              ? 'unreadable'
              : r?.draft
                ? 'draft'
                : !grade && q.sources.find((s) => s.source.startsWith('own grades'))?.status === 'available'
                  ? 'no_visible_row'
                  : 'unverified',
            earlierSubmission: r ? !!r.handedIn.length : null,
          },
        ];
      });
    },
  ),
];
