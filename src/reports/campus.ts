import { z } from 'zod';
import { courseLabel, displayName, roleLabel } from '../client/index.js';
import { course, date, day, group, id, instant, recent, report, sample, stamp } from './core.js';

const selection = { courses: z.array(id).min(1).max(8) };
const pair = { courses: ['_1_1', '_2_1'] };
export const campus = [
  report(
    'term_history',
    '¿Qué cursé en cada periodo?',
    'memberships + terms',
    'Join historical, hidden and current memberships to term dates. Closed and unavailable are distinct.',
    {},
    {},
    async (q) => {
      const [members, terms] = await Promise.all([
        q.memberships(),
        q.read('terms', () => q.client.listTerms({ limit: 500 })),
      ]);
      return members
        .map((m) => {
          const t = m.course?.term ?? terms.find((t) => t.id === m.course?.termId);
          if (!t) q.gaps.add('Missing term metadata');
          return {
            courseId: m.courseId,
            title: courseLabel(m.course),
            term: t?.name,
            start: t?.startDate,
            end: t?.endDate,
            hidden: m.userHasHidden,
            closed: m.course?.isClosed,
            available: m.course?.isAvailable,
          };
        })
        .sort((a, b) => (b.start ?? '').localeCompare(a.start ?? ''));
    },
  ),
  report(
    'enrollment_changes',
    '¿Qué inscripciones cambiaron desde el lunes?',
    'memberships',
    'Find new or revised memberships since an inclusive timestamp. Does not infer withdrawals.',
    { since: instant },
    { since: date },
    async (q, a) =>
      (await q.memberships()).flatMap((m) => {
        if (!stamp(m.enrollmentDate) && !stamp(m.modifiedDate)) q.gaps.add('Some enrollment dates unknown');
        return recent(m.modifiedDate, a.since) || recent(m.enrollmentDate, a.since)
          ? [
              {
                courseId: m.courseId,
                title: courseLabel(m.course),
                enrolled: stamp(m.enrollmentDate),
                updated: stamp(m.modifiedDate),
                role: roleLabel(m),
              },
            ]
          : [];
      }),
  ),
  report(
    'course_comparison',
    '¿En qué se diferencian dos secciones?',
    'courses',
    'Compare availability, term, delivery, pacing and enrollment fields side by side. Only observed differences count.',
    { left: id, right: id },
    { left: '_1_1', right: '_2_1' },
    async (q, a) => {
      const [l, r] = await Promise.all(
        [a.left, a.right].map((c) => q.read('course/' + c, async () => [await q.client.getCourse(c)])),
      );
      return (
        [
          'name',
          'courseId',
          'termId',
          'isAvailable',
          'isClosed',
          'ultraStatus',
          'paceType',
          'courseViewOption',
          'enrollmentType',
          'durationType',
        ] as const
      ).map((field) => {
        const left = l?.[0]?.[field],
          right = r?.[0]?.[field];
        return {
          field,
          left: left ?? null,
          right: right ?? null,
          different: left == null || right == null ? null : left !== right,
        };
      });
    },
  ),
  report(
    'teaching_directory',
    '¿Qué profesores comparten mis materias?',
    'instructional roster',
    'Group confirmed instructors across selected courses by account. Omit student names, user IDs and contact details.',
    selection,
    pair,
    async (q, a) => {
      const staff = await q.across([...new Set(a.courses)], async (c) =>
        (await q.read('staff/' + c, () => q.client.listRoster(c, { limit: 500 })))
          .filter((m) => m.role === 'P' || m.courseRole?.isActAsInstructor)
          .flatMap((m) => (m.user?.id ? [{ key: m.user.id, name: displayName(m.user), courseId: c }] : [])),
      );
      return group(staff, (m) => m.key).map(([key, rows]) => ({
        name: rows[0]!.name === key ? null : rows[0]!.name,
        courses: rows.map((r) => r.courseId),
      }));
    },
  ),
  report(
    'signup_windows',
    '¿A qué grupos aún puedo solicitar ingreso?',
    'groups + sign-up sheets',
    'Match group capacities to sign-up sheets at a specified time. A candidate is not an enrollment guarantee.',
    { ...course, at: instant },
    { ...sample, at: date },
    async (q, a) => {
      const [groups, sets] = await Promise.all([
        q.read('groups', () => q.client.listGroups(a.courseId, { members: false })),
        q.read('group sets', () => q.client.listGroupSets(a.courseId)),
      ]);
      return groups.map((g) => {
        const set = sets.find((s) => s.id === g.groupSetId),
          sheet = g.signUpSheet ?? set?.signUpSheet;
        const start = stamp(sheet?.enrollmentStartDate),
          end = stamp(sheet?.enrollmentEndDate);
        const cap = g.maximumEnrollment ?? set?.maximumEnrollment;
        const free = cap && cap > 0 && g.studentCount != null ? Math.max(0, cap - g.studentCount) : null;
        return {
          groupId: g.id,
          title: g.title,
          start,
          end,
          free,
          selfEnrollment: g.isSelfEnrolledAllowed ?? set?.isSelfEnrolledAllowed,
          inWindow:
            start && end ? Date.parse(start) <= Date.parse(a.at) && Date.parse(a.at) < Date.parse(end) : null,
        };
      });
    },
  ),
  report(
    'team_commitments',
    '¿Cuáles son mis equipos y puedo cambiarme?',
    'own group memberships',
    'Find your own teams across selected courses, with change policy and group size. No peer directory.',
    selection,
    pair,
    async (q, a) =>
      q.across([...new Set(a.courses)], async (courseId) => {
        const groups = await q.read('teams/' + courseId, () => q.client.listGroups(courseId));
        if (groups.some((g) => !g.memberships && g.studentCount !== 0)) q.gaps.add('Some memberships unavailable');
        return groups
          .filter((g) => g.memberships?.some((m) => m.userId === q.me))
          .map((g) => ({
            courseId,
            groupId: g.id,
            title: g.title,
            mayChange: g.signUpSheet?.allowMembersToChangeGroups ?? null,
            size: g.studentCount ?? g.memberships?.length,
          }));
      }),
  ),
  report(
    'course_access',
    '¿Qué secciones se pueden consultar realmente?',
    'first pages of five course resources',
    'Probe read access to content, own grades, conversation metadata, notices and attendance without opening messages.',
    course,
    sample,
    async (q, { courseId: c }) => {
      await Promise.all([
        q.read('content', () => q.client.listTopLevelContents(c, { limit: 1 })),
        q.read('own grades', () => q.client.listGrades(c, q.me, { limit: 1 })),
        q.read('conversations', () => q.client.listConversations(c, { limit: 1 })),
        q.read('announcements', () => q.client.listCourseAnnouncements(c, { limit: 1 })),
        q.read('attendance', () => q.client.listAttendance(c, { limit: 1 })),
      ]);
      return q.sources.map((s) => ({
        section: s.source,
        readable: s.status === 'available' || s.status === 'partial',
        code: s.code,
      }));
    },
  ),
  report(
    'attendance_trend',
    '¿Cómo cambió mi asistencia entre dos periodos?',
    'own attendance',
    'Compare recorded status counts before and after a cutoff. Undated meetings are separate. No inferred penalties.',
    { ...course, cutoff: instant },
    { ...sample, cutoff: date },
    async (q, a) => {
      const rows = await q.read('attendance', () => q.client.listAttendance(a.courseId, { limit: 500 }));
      return group(rows, (r) => r.status ?? 'unknown').map(([status, records]) => {
        const dated = records.filter((r) => stamp(r.date));
        const after = dated.filter((r) => recent(r.date, a.cutoff)).length;
        return { status, before: dated.length - after, after, undated: records.length - dated.length };
      });
    },
  ),
  report(
    'return_to_study',
    '¿En qué cursos llevo tiempo sin entrar y hubo cambios?',
    'membership last access + course activity',
    'Correlate last course access with more recent activity in the visible feed. Activity is a lower bound.',
    { days: z.number().int().min(1).max(365) },
    { days: 7 },
    async (q, a) => {
      const members = await q.memberships();
      const feed = await q.read('activity', async () => {
        const stream = await q.client.getStream();
        if (stream.sv_moreData) q.gaps.add('Feed truncated');
        return stream.sv_streamEntries!;
      });
      return members.flatMap((m) => {
        const last = stamp(m.lastAccessDate);
        const idle = last ? Math.floor((Date.now() - Date.parse(last)) / day) : null;
        if (idle !== null && idle < a.days) return [];
        return [
          {
            courseId: m.courseId,
            title: courseLabel(m.course),
            last,
            idleDays: idle,
            observedSince:
              last && q.sources.at(-1)?.status === 'available'
                ? feed.filter((f) => f.se_courseId === m.courseId && recent(f.se_timestamp, last)).length
                : null,
          },
        ];
      });
    },
  ),
];
