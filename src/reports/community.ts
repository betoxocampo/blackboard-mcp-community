import { z } from 'zod';
import { plainText } from '../lib/brief.js';
import {
  course,
  date,
  group,
  id,
  instant,
  label,
  match,
  recent,
  report,
  sample,
  stamp,
  term,
  type Query,
} from './core.js';

const forum = { ...course, forumId: id };
const example = { ...sample, forumId: '_7_1' };
const notices = (q: Query, c: string) =>
  q.read('announcements/' + c, async () =>
    (await q.client.listCourseAnnouncements(c, { limit: 300 })).filter(
      (n) => !n.isDraft && (!n.courseId || n.courseId === c),
    ),
  );
const posts = (q: Query, c: string, f: string) =>
  q.read('forum/' + f, async () =>
    (await q.client.listForumMessages(c, f, { limit: 200 })).filter((p) => !p.forumId || p.forumId === f),
  );
const threads = (q: Query, c: string) =>
  q.read('conversation list/' + c, async () =>
    (await q.client.listConversations(c, { limit: 300 })).filter((t) => !t.courseId || t.courseId === c),
  );

export const community = [
  report(
    'forum_search',
    '¿Dónde se discutió esta palabra en los foros?',
    'visible top-level forum posts',
    'Search subjects and bodies across selected discussion forums. Return snippets without author identifiers.',
    { ...course, forums: z.array(id).min(1).max(8), query: term },
    { ...sample, forums: ['_7_1'], query: 'Lab' },
    async (q, a) =>
      q.across([...new Set(a.forums)], async (forumId) =>
        (await posts(q, a.courseId, forumId)).flatMap((p) =>
          match(a.query, p.subject, plainText(p.body))
            ? [{ forumId, postId: p.id, subject: p.subject, excerpt: label(plainText(p.body)) }]
            : [],
        ),
      ),
  ),
  report(
    'forum_participation',
    '¿En cuáles hilos he participado?',
    'non-anonymous own posts + direct replies',
    'Locate your own contributions among visible threads and direct replies. Never attribute anonymous posts.',
    forum,
    example,
    async (q, a) =>
      q.across(await posts(q, a.courseId, a.forumId), async (p) => {
        const replies =
          p.replyCount === 0
            ? []
            : await q.read('replies/' + p.id, () =>
                q.client.listForumReplies(a.courseId, a.forumId, p.id, { limit: 100 }),
              );
        return [p, ...replies]
          .filter((m) => m.isAnonymous === false && m.userId === q.me)
          .map((m) => ({
            thread: p.id,
            post: m.id,
            created: stamp(m.createdDate),
            kind: m.id === p.id ? 'post' : 'reply',
          }));
      }),
  ),
  report(
    'discussion_openings',
    '¿Qué temas siguen sin respuesta y desde cuándo?',
    'post reply counts',
    'Find discussion starters with explicitly zero replies. Missing counts remain unknown and are excluded.',
    forum,
    example,
    async (q, a) =>
      (await posts(q, a.courseId, a.forumId)).flatMap((p) => {
        if (p.replyCount == null) q.gaps.add('Reply counts unavailable on some posts');
        const created = stamp(p.createdDate);
        return p.replyCount === 0
          ? [
              {
                thread: p.id,
                subject: p.subject,
                created,
                hoursOpen: created ? Math.floor((Date.now() - Date.parse(created)) / 3600000) : null,
              },
            ]
          : [];
      }),
  ),
  report(
    'thread_activity',
    '¿Qué respuestas o ediciones llegaron desde mi revisión del foro?',
    'forum starters + direct replies',
    'Reconstruct direct reply activity and edits since a checkpoint, including replies to older posts. No author attribution.',
    { ...forum, since: instant },
    { ...example, since: date },
    async (q, a) =>
      q.across(await posts(q, a.courseId, a.forumId), async (p) => {
        const replies =
          p.replyCount === 0
            ? []
            : await q.read('replies/' + p.id, () =>
                q.client.listForumReplies(a.courseId, a.forumId, p.id, { limit: 100 }),
              );
        return [p, ...replies]
          .filter((m) => recent(m.modifiedDate ?? m.createdDate, a.since))
          .map((m) => ({
            thread: p.id,
            post: m.id,
            subject: m.subject,
            created: stamp(m.createdDate),
            modified: stamp(m.modifiedDate),
            excerpt: label(plainText(m.body)),
          }));
      }),
  ),
  report(
    'notice_revisions',
    '¿Qué avisos se editaron después de publicados?',
    'announcement creation and modification times',
    'Detect edits to older announcements since a checkpoint. The current text cannot reconstruct the previous wording.',
    { ...course, since: instant },
    { ...sample, since: date },
    async (q, a) =>
      (await notices(q, a.courseId)).flatMap((n) => {
        const original = stamp(n.createdDate),
          edited = stamp(n.modifiedDate);
        if (!original || !edited) q.gaps.add('Edit history unavailable for some notices');
        return original && edited && edited > original && recent(edited, a.since)
          ? [{ id: n.id, title: n.title, original, edited, current: label(plainText(n.body)) }]
          : [];
      }),
  ),
  report(
    'expiring_notices',
    '¿Cuáles avisos dejarán de estar visibles pronto?',
    'announcement availability restrictions',
    'Find notices with an explicit visibility end in the requested interval. These are not assignment deadlines.',
    { ...course, since: instant, until: instant },
    { ...sample, since: date, until: '2026-03-08T00:00:00Z' },
    async (q, a) =>
      (await notices(q, a.courseId))
        .filter(
          (n) =>
            recent(n.endDateRestriction ?? undefined, a.since) &&
            !recent(n.endDateRestriction ?? undefined, a.until),
        )
        .map((n) => ({
          id: n.id,
          title: n.title,
          ends: stamp(n.endDateRestriction),
          read: n.readStatus?.isRead ?? null,
        })),
  ),
  report(
    'inbox_age',
    '¿De qué antigüedad son mis hilos con mensajes pendientes?',
    'conversation counters + thread timestamps',
    'Bucket unread counts by age of thread activity, without fetching individual messages. Activity age is not message age.',
    course,
    sample,
    async (q, a) => {
      const rows = await threads(q, a.courseId);
      if (rows.some((t) => t.unreadCount == null)) q.gaps.add('Some unread counts missing');
      return group(
        rows.filter((t) => (t.unreadCount ?? 0) > 0),
        (t) => {
          const d = stamp(t.updatedDate ?? t.modifiedDate ?? t.createdDate);
          if (!d) return 'unknown';
          const hours = (Date.now() - Date.parse(d)) / 3600000;
          return hours < 24 ? 'under 24 hours' : hours < 168 ? '1 to 7 days' : '7 days or more';
        },
      ).map(([age, g]) => ({ age, threads: g.length, unread: g.reduce((s, t) => s + t.unreadCount!, 0) }));
    },
  ),
  report(
    'channel_search',
    '¿La indicación estaba en un mensaje, un aviso o el material?',
    'notice bodies + thread previews + content text',
    'Locate a phrase across course channels. Message results are metadata only. Does not open any conversation.',
    { ...course, query: term },
    { ...sample, query: 'Lab' },
    async (q, a) => {
      const [ns, ts, tree] = await Promise.all([
        notices(q, a.courseId),
        threads(q, a.courseId),
        q.tree(a.courseId),
      ]);
      return [
        ...ns.map((n) => ({ kind: 'announcement', id: n.id, title: n.title, text: plainText(n.body) })),
        ...ts.map((t) => ({
          kind: 'conversation',
          id: t.id,
          title: t.title ?? t.subject,
          text: t.lastMessagePreview,
        })),
        ...tree.map((n) => ({
          kind: 'material',
          id: n.id,
          title: n.title,
          text: plainText(n.body) || n.description,
        })),
      ]
        .filter((r) => match(a.query, r.title, r.text))
        .map((r) => ({ ...r, text: label(r.text) }));
    },
  ),
  report(
    'activity_coverage',
    '¿Para qué cursos hay evidencia reciente en el flujo de actividad?',
    'course memberships + stream providers',
    'Compare enrolled courses against the visible feed since a timestamp. Show feed limits, providers and last observed activity.',
    { since: instant },
    { since: date },
    async (q, a) => {
      const members = await q.memberships();
      const rows = await q.read('stream', async () => {
        const s = await q.client.getStream();
        if (s.sv_moreData) q.gaps.add('Feed truncated');
        return s.sv_streamEntries!;
      });
      return members.map((m) => {
        const events = rows.filter((r) => r.se_courseId === m.courseId && recent(r.se_timestamp, a.since));
        return {
          courseId: m.courseId,
          observed: q.sources.at(-1)?.status === 'available' ? events.length : null,
          providers: [...new Set(events.map((r) => r.se_provider))].slice(0, 20),
          latest:
            events
              .map((e) => stamp(e.se_timestamp))
              .sort()
              .at(-1) ?? null,
        };
      });
    },
  ),
];
