import { z } from 'zod';
import type { BbGrade, BbGradeColumn } from '../client/index.js';
import { course, date, group, id, instant, recent, report, sample, stamp, type Query } from './core.js';

export const title = (c?: BbGradeColumn) => c?.effectiveColumnName ?? c?.columnName;
export function score(g?: BbGrade, c = g?.column) {
  if (!g || g.isExempt || g.isCorrupt || c?.gradesReleased === false || g.column?.gradesReleased === false)
    return null;
  return g.effectiveScore ?? g.displayGrade?.score ?? (c?.gradesReleased ? g.manualScore : null) ?? null;
}
async function ledger(q: Query, c: string) {
  const [grades, columns] = await Promise.all([q.grades(c), q.columns(c)]);
  return grades.flatMap((g) => {
    const columnId = g.columnId ?? g.column?.id;
    const col = columns.find((c) => c.id === columnId) ?? g.column;
    if (!col || !columnId || g.isCalculatedColumnGrade || col.calculatedFormula) return [];
    const points = score(g, col),
      max = col.possible ?? g.pointsPossible ?? g.displayGrade?.possible;
    if (points == null || !max || max < 0) return [];
    return [
      {
        columnId,
        title: title(col),
        category: col.gradebookCategory?.title ?? col.gradebookCategoryId ?? null,
        points,
        max,
        percent: (100 * points) / max,
        formative: col.isFormative ?? null,
      },
    ];
  });
}
const column = { ...course, columnId: id };
const example = { ...sample, columnId: '_6_1' };
export const marks = [
  report(
    'rubric_index',
    '¿Qué actividades tienen rúbrica y qué criterios son visibles?',
    'column rubric associations',
    'Find attached rubrics and project only titles and criterion labels explicitly embedded in student-visible columns. No inferred scoring rules.',
    course,
    sample,
    async (q, a) =>
      (await q.columns(a.courseId)).flatMap((c) => {
        const parsed = z
          .object({
            associatedRubrics: z.array(
              z.object({
                title: z.string().optional(),
                criteria: z.array(z.object({ title: z.string() })).optional(),
              }),
            ),
          })
          .safeParse(c);
        const rubrics = parsed.success ? parsed.data.associatedRubrics : [];
        if (!c.hasRubricAssociations && !rubrics.length) {
          if (c.hasRubricAssociations == null) q.gaps.add('Rubric association not reported for some items');
          return [];
        }
        if (!rubrics.length || rubrics.some((r) => !r.criteria?.length))
          q.gaps.add('Some rubric criteria unavailable');
        return rubrics.length
          ? rubrics.flatMap((r) =>
              (r.criteria?.length ? r.criteria : [{ title: null }]).map((k) => ({
                columnId: c.id,
                title: title(c),
                rubric: r.title ?? null,
                criterion: k.title,
              })),
            )
          : [{ columnId: c.id, title: title(c), rubric: null, criterion: null }];
      }),
  ),
  report(
    'grading_scale',
    '¿Cómo se convierte una puntuación en letra en esta actividad?',
    'column + grading schema',
    'Inspect published grading symbols and boundaries for one column. No projection when a scale is missing.',
    column,
    example,
    async (q, a) => {
      const col = (await q.columns(a.courseId)).find((c) => c.id === a.columnId);
      if (!col?.gradingSchemaId) {
        q.gaps.add('No scale ID visible');
        return [];
      }
      const [s] = await q.read('schema', async () => [
        await q.client.getGradeSchema(a.courseId, col.gradingSchemaId!),
      ]);
      if (!s?.symbols?.length) q.gaps.add('No boundaries exposed');
      return (s?.symbols ?? []).map((r) => ({
        scale: s?.title,
        type: s?.scaleType,
        symbol: r.text,
        lower: r.lowerBound,
        upper: r.upperBound,
        value: r.absoluteValue,
      }));
    },
  ),
  report(
    'category_points',
    '¿Cuántos puntos llevo en cada categoría?',
    'own grades + category metadata',
    'Aggregate comparable visible item points by category, excluding calculated and exempt rows. No weighting or course-grade inference.',
    course,
    sample,
    async (q, a) =>
      group(await ledger(q, a.courseId), (r) => r.category ?? 'uncategorized').map(([category, g]) => ({
        category,
        items: g.length,
        earned: g.reduce((s, r) => s + r.points, 0),
        possible: g.reduce((s, r) => s + r.max, 0),
      })),
  ),
  report(
    'published_total',
    '¿Qué muestra la columna final de Blackboard?',
    'final column + own column grade',
    'Retrieve only the provider-designated final column and its released value. Never substitute a calculated estimate.',
    course,
    sample,
    async (q, a) => {
      const [col] = await q.read('final column', async () => {
        const c = await q.client.getFinalGradeColumn(a.courseId);
        return c && c.visible !== false && c.visibleInBook !== false && !c.deleted ? [c] : [];
      });
      if (!col) {
        q.gaps.add('Final column unavailable');
        return [];
      }
      const [g] = await q.read('own final grade', () => q.client.getColumnGrades(a.courseId, col.id, q.me));
      const released =
        col.gradesReleased === true && !!g && !g.isExempt && !g.isCorrupt && g.column?.gradesReleased !== false;
      if (!released) q.gaps.add('No confirmed release');
      return [
        {
          columnId: col.id,
          title: title(col),
          released: col.gradesReleased ?? null,
          points: released ? score(g, col) : null,
          display: released ? g?.displayGrade?.text : null,
          possible: col.possible,
        },
      ];
    },
  ),
  report(
    'grade_changes',
    '¿Qué notas cambiaron respecto a mis valores anteriores?',
    'own grades + supplied snapshot',
    'Compare provided prior points by column ID to current visible points. Unknown values never become zero.',
    {
      ...course,
      previous: z
        .array(z.object({ columnId: id, points: z.number() }))
        .min(1)
        .max(100),
    },
    { ...sample, previous: [{ columnId: '_6_1', points: 7 }] },
    async (q, a) => {
      const grades = await q.grades(a.courseId);
      return a.previous.map((p) => {
        const g = grades.find((g) => (g.columnId ?? g.column?.id) === p.columnId);
        const current = score(g);
        return {
          columnId: p.columnId,
          title: title(g?.column),
          prior: p.points,
          current,
          delta: current === null ? null : current - p.points,
        };
      });
    },
  ),
  report(
    'point_gaps',
    '¿Dónde me faltaron más puntos para mi meta personal?',
    'visible graded items',
    'Rank point differences to a personal percentage target on scored items. This is a study aid, not a passing policy.',
    { ...course, target: z.number().min(0).max(100) },
    { ...sample, target: 90 },
    async (q, a) =>
      (await ledger(q, a.courseId))
        .filter((r) => r.percent < a.target)
        .map((r) => ({ ...r, target: a.target, gap: Number(((a.target * r.max) / 100 - r.points).toFixed(4)) }))
        .sort((x, y) => y.gap - x.gap),
  ),
  report(
    'grade_coverage',
    '¿Qué parte del libro tiene puntuaciones consultables?',
    'scorable columns + own grades',
    'Reconcile visible scorable columns with own records. Distinguish missing rows, exemptions, unreleased values and pending grading.',
    course,
    sample,
    async (q, a) => {
      const [columns, grades] = await Promise.all([q.columns(a.courseId), q.grades(a.courseId)]);
      const complete = q.sources.every((s) => s.status === 'available');
      return columns
        .filter((c) => c.scorable !== false)
        .map((c) => {
          const g = grades.find((g) => (g.columnId ?? g.column?.id) === c.id);
          const evidence = !g
            ? complete
              ? 'no_visible_record'
              : 'unverified'
            : g.isExempt
              ? 'exempt'
              : c.gradesReleased === false
                ? 'unreleased'
                : score(g, c) != null
                  ? 'scored'
                  : g.status === 'NEEDS_GRADING'
                    ? 'awaiting_grade'
                    : 'unknown';
          return {
            columnId: c.id,
            title: title(c),
            evidence,
            possible: c.possible,
            calculated: !!c.calculatedFormula,
          };
        });
    },
  ),
  report(
    'grading_revisions',
    '¿Qué notas muestran una revisión manual desde ayer?',
    'grade override timestamps',
    'Trace timestamped grade overrides, preserving the provider override flag. Does not infer a new grade from unread status.',
    { ...course, since: instant },
    { ...sample, since: date },
    async (q, a) =>
      (await q.grades(a.courseId))
        .filter((g) => recent(g.lastOverrideDate, a.since))
        .map((g) => ({
          columnId: g.columnId,
          title: title(g.column),
          when: stamp(g.lastOverrideDate),
          overridden: g.displayGrade?.isOverride ?? null,
          points: score(g),
        })),
  ),
  report(
    'practice_comparison',
    '¿Cómo me va en la práctica frente a los demás trabajos?',
    'formative flag + own scored items',
    'Compare median item percentages by reported formative status. Unknown classification is a separate group.',
    course,
    sample,
    async (q, a) =>
      group(await ledger(q, a.courseId), (r) => String(r.formative)).map(([, g]) => {
        const sorted = g.map((r) => r.percent).sort((a, b) => a - b);
        return {
          formative: g[0]!.formative,
          items: g.length,
          medianPercent: (sorted[Math.floor((g.length - 1) / 2)]! + sorted[Math.floor(g.length / 2)]!) / 2,
        };
      }),
  ),
];
