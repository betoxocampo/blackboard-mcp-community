import { z } from 'zod';
import { BlackboardError } from '../lib/errors.js';
import { course, date, day, group, id, instant, report, sample, stamp, type Query } from './core.js';

const range = { since: instant, until: instant };
const period = { since: date, until: '2026-03-08T00:00:00Z' };
const zone = z
  .string()
  .max(80)
  .refine((v) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: v });
      return true;
    } catch {
      return false;
    }
  }, 'Use an IANA time zone');
type Window = typeof period;
function validate(a: Window) {
  const span = Date.parse(a.until) - Date.parse(a.since);
  if (span <= 0 || span > day * 90)
    throw new BlackboardError('BAD_INPUT', 'Select a positive window of up to 90 days.');
}
function local(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'medium' }).format(
    Date.parse(iso),
  );
}
async function events(q: Query, a: Window) {
  validate(a);
  const rows = await q.read('calendar', () =>
    q.client.listCalendarItems({ since: a.since, until: a.until, limit: 500 }),
  );
  return rows
    .flatMap((e) => {
      const start = stamp(e.startDate),
        end = stamp(e.endDate);
      if (!start || !end || end <= start) {
        q.gaps.add('Calendar intervals missing or invalid');
        return [];
      }
      if (Date.parse(start) >= Date.parse(a.until) || Date.parse(end) <= Date.parse(a.since)) return [];
      return [{ id: e.id, title: e.title, start, end, location: e.location, calendar: e.calendarId }];
    })
    .sort((x, y) => x.start.localeCompare(y.start));
}
async function dues(q: Query, a: Window) {
  validate(a);
  const rows = await q.read('to-do', () =>
    q.client.listTodo({ since: a.since, until: a.until, annotateSubmissions: false }),
  );
  return rows
    .flatMap((t) => {
      const due = stamp(t.dueDate);
      if (!due) {
        q.gaps.add('Unusable deadline');
        return [];
      }
      if (Date.parse(due) < Date.parse(a.since) || Date.parse(due) >= Date.parse(a.until)) return [];
      return [
        {
          courseId: t._courseId ?? t.column?.courseId,
          columnId: t.column?.id,
          title: t.title ?? t.column?.columnName,
          due,
        },
      ];
    })
    .sort((x, y) => x.due.localeCompare(y.due));
}
export const planning = [
  report(
    'local_agenda',
    '¿Qué clases y entregas tengo en mi zona horaria?',
    'calendar + to-do',
    'Merge event starts and due dates in an IANA zone with UTC evidence. Half-open window. Dates alone do not imply missing work.',
    { ...range, zone },
    { ...period, zone: 'America/Mexico_City' },
    async (q, a) => {
      const [calendar, tasks] = await Promise.all([events(q, a), dues(q, a)]);
      return [
        ...calendar.map((e) => ({ ...e, at: e.start, kind: 'calendar' })),
        ...tasks.map((t) => ({ ...t, at: t.due, kind: 'deadline' })),
      ]
        .sort((x, y) => x.at.localeCompare(y.at))
        .map((e) => ({ ...e, local: local(e.at, a.zone), zone: a.zone }));
    },
  ),
  report(
    'schedule_conflicts',
    '¿Qué eventos se traslapan?',
    'calendar intervals',
    'Identify overlapping calendar events and compute overlap minutes. Adjacent events are compatible.',
    range,
    period,
    async (q, a) => {
      const rows = q.cap(await events(q, a), 100);
      return rows.flatMap((x, i) =>
        rows
          .slice(i + 1)
          .filter((y) => y.start < x.end)
          .map((y) => ({
            first: x.id,
            second: y.id,
            titles: [x.title, y.title],
            from: y.start,
            minutes: (Math.min(Date.parse(x.end), Date.parse(y.end)) - Date.parse(y.start)) / 60000,
          })),
      );
    },
  ),
  report(
    'study_windows',
    '¿Cuándo tengo 45 minutos libres para estudiar?',
    'calendar union',
    'Subtract overlapping busy intervals from a bounded window. Only gaps in the visible Blackboard calendar are candidates.',
    { ...range, minutes: z.number().int().min(5).max(1440) },
    { ...period, minutes: 45 },
    async (q, a) => {
      const rows = await events(q, a);
      if (q.gaps.size || q.sources.some((s) => s.status !== 'available')) return [];
      let cursor = Date.parse(a.since);
      const gaps = [];
      for (const e of [...rows, { start: a.until, end: a.until }]) {
        const span = (Date.parse(e.start) - cursor) / 60000;
        if (span >= a.minutes) gaps.push({ start: stamp(cursor), end: stamp(e.start), minutes: span });
        cursor = Math.max(cursor, Date.parse(e.end));
      }
      return gaps;
    },
  ),
  report(
    'deadline_clusters',
    '¿Qué entregas vencen muy cerca una de otra?',
    'student to-do',
    'Cluster consecutive deadlines separated by at most the requested hours. Report chains across courses.',
    { ...range, hours: z.number().min(0).max(168) },
    { ...period, hours: 24 },
    async (q, a) => {
      const tasks = await dues(q, a);
      let cluster = 0,
        previous = -Infinity;
      const assigned = tasks.map((t) => {
        const ms = Date.parse(t.due);
        if (ms - previous > a.hours * 3600000) cluster++;
        previous = ms;
        return { ...t, cluster };
      });
      return group(assigned, (t) => String(t.cluster)).flatMap(([, g]) => (g.length > 1 ? g : []));
    },
  ),
  report(
    'deadline_during_event',
    '¿Qué vence mientras estoy en otra actividad?',
    'to-do + calendar',
    'Match each due instant to calendar intervals containing it. Inspect event IDs for duplicate reminders.',
    range,
    period,
    async (q, a) => {
      const [calendar, tasks] = await Promise.all([events(q, a), dues(q, a)]);
      return tasks.flatMap((t) =>
        calendar
          .filter((e) => e.start <= t.due && e.end > t.due)
          .map((e) => ({ ...t, eventId: e.id, event: e.title, ends: e.end })),
      );
    },
  ),
  report(
    'weekly_load',
    '¿En qué semana se concentra la carga por materia?',
    'student to-do',
    'Count dated activities by course and Monday-based local week. Counts describe deadlines, not hours of effort.',
    { ...range, zone },
    { ...period, zone: 'UTC' },
    async (q, a) => {
      const rows = (await dues(q, a)).map((t) => {
        const d = new Date(local(t.due, a.zone).slice(0, 10) + 'T00:00:00Z');
        d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
        return { ...t, monday: d.toISOString().slice(0, 10) };
      });
      return group(rows, (r) => r.monday + '/' + r.courseId).map(([, g]) => ({
        week: g[0]!.monday,
        courseId: g[0]!.courseId,
        zone: a.zone,
        count: g.length,
        first: g[0]!.due,
        last: g.at(-1)!.due,
      }));
    },
  ),
  report(
    'date_discrepancies',
    '¿Difieren las fechas del curso y mis vencimientos?',
    'student to-do + columns',
    'Compare personal to-do dates against course columns by exact ID. A discrepancy alone does not prove an extension.',
    { ...course, ...range },
    { ...sample, ...period },
    async (q, a) => {
      const [tasks, columns] = await Promise.all([dues(q, a), q.columns(a.courseId)]);
      return tasks
        .filter((t) => t.courseId === a.courseId)
        .flatMap((t) => {
          const c = columns.find((c) => c.id === t.columnId);
          const courseDate = stamp(c?.dueDate);
          if (!courseDate) q.gaps.add('Some column dates unavailable');
          return courseDate !== t.due
            ? [
                {
                  ...t,
                  courseDate,
                  differenceMinutes: courseDate ? (Date.parse(t.due) - Date.parse(courseDate)) / 60000 : null,
                },
              ]
            : [];
        });
    },
  ),
  report(
    'my_exceptions',
    '¿Hay adaptaciones de fecha o tiempo registradas para mí?',
    'own membership + gradebook exceptions',
    'Read extensions only for your verified membership. Return reported column and date or time fields when provided.',
    course,
    sample,
    async (q, a) => {
      const m = (await q.memberships()).find((m) => m.courseId === a.courseId && m.userId === q.me);
      if (!m?.id) {
        q.gaps.add('Own membership ID unavailable');
        return [];
      }
      const rows = await q.read('own exceptions', () => q.client.listDueDateExceptions(a.courseId, m.id!));
      return rows.flatMap((row) => {
        const r = z
          .object({ columnId: id.optional(), dueDate: instant.optional(), timeLimit: z.number().optional() })
          .safeParse(row);
        if (!r.success || !Object.keys(r.data).length) {
          q.gaps.add('Unrecognized exception details');
          return [];
        }
        return [r.data];
      });
    },
  ),
  report(
    'event_changes',
    '¿Reprogramaron mi clase respecto a la agenda guardada?',
    'calendar + supplied prior starts',
    'Compare saved event IDs and start instants to the current calendar. Missing IDs remain unobserved, never cancelled by inference.',
    {
      ...range,
      previous: z
        .array(z.object({ id: z.string().min(1).max(120), start: instant }))
        .min(1)
        .max(100),
    },
    { ...period, previous: [{ id: '_8_1', start: date }] },
    async (q, a) => {
      const rows = await events(q, a);
      return a.previous.map((p) => {
        const e = rows.find((r) => r.id === p.id);
        return {
          id: p.id,
          prior: p.start,
          current: e?.start ?? null,
          change: e ? (stamp(p.start) === e.start ? 'unchanged' : 'moved') : 'unobserved',
        };
      });
    },
  ),
];
