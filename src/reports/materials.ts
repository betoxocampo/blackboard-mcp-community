import { z } from 'zod';
import { fileDetailOf, isContainer, type BbContent } from '../client/index.js';
import { assignmentBriefOf, extractLinks, plainText } from '../lib/brief.js';
import {
  course,
  date,
  fold,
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
} from './core.js';

function ref(n: BbContent) {
  return { contentId: n.id, title: label(n.title), path: n._path, kind: n.contentHandler };
}
const root = { ...course, rootId: id.optional().describe('Limit to descendants of this module or folder.') };
const text = (n: BbContent) =>
  [n.description, plainText(n.body), assignmentBriefOf(n)?.instructionsText].filter(Boolean).join(' ');
export const materials = [
  report(
    'syllabus_locator',
    '¿Dónde está el temario y qué documento lo menciona?',
    'content tree + document names',
    'Rank syllabus candidates by title, file name and mentions in visible text. Matches require review.',
    course,
    sample,
    async (q, a) =>
      (await q.tree(a.courseId))
        .flatMap((n) => {
          const pattern =
            /\b(temario|syllabus|programa de (curso|la asignatura)|course outline|plan de estudios|guia docente)\b/;
          const evidence = [n.title, fileDetailOf(n)?.fileName, text(n)].flatMap((s, i) =>
            pattern.test(fold(s)) ? ['title', 'filename', 'mention'][i]! : [],
          );
          return evidence.length
            ? [
                {
                  ...ref(n),
                  evidence,
                  rank: evidence.includes('title') ? 1 : evidence.includes('filename') ? 2 : 3,
                },
              ]
            : [];
        })
        .sort((a, b) => a.rank - b.rank),
  ),
  report(
    'module_progress',
    '¿Cómo voy en cada módulo según los estados visibles?',
    'module children + content state',
    'Group direct children by parent and explicit state. Reviewable content is not proof of completion. Never marks reviewed.',
    root,
    sample,
    async (q, a) => {
      const nodes = await q.tree(a.courseId, a.rootId);
      if (nodes.length && !nodes.some((n) => n.state)) q.gaps.add('Course did not expose progress states');
      return group(nodes, (n) => n.parentId ?? a.rootId ?? 'root').map(([parent, items]) => ({
        parent,
        title: nodes.find((n) => n.id === parent)?.title,
        count: items.length,
        reviewable: items.filter((n) => n.isReviewable).length,
        reportedStates: group(items, (n) => n.state ?? 'unknown').map(([state, rows]) => ({
          state,
          count: rows.length,
        })),
        ordered: items.some((n) => n.inSequence),
      }));
    },
  ),
  report(
    'material_revisions',
    '¿Qué materiales cambiaron aunque no salgan en novedades?',
    'content modification timestamps',
    'Scan the nested tree for modification times since an inclusive cursor. Changes may be edits or new material.',
    { ...root, since: instant },
    { ...sample, since: date },
    async (q, a) => {
      const nodes = await q.tree(a.courseId, a.rootId);
      if (nodes.some((n) => !stamp(n.modifiedDate))) q.gaps.add('Undated resources excluded');
      return nodes
        .filter((n) => recent(n.modifiedDate, a.since))
        .map((n) => ({ ...ref(n), modified: stamp(n.modifiedDate)! }))
        .sort((a, b) => b.modified.localeCompare(a.modified));
    },
  ),
  report(
    'learning_path',
    '¿En qué orden llego a este recurso?',
    'content hierarchy + sequence flags',
    'Trace ancestors of one item to the root and identify its previous and next siblings. Sequence flags do not imply prerequisites.',
    { ...course, contentId: id },
    { ...sample, contentId: '_4_1' },
    async (q, a) => {
      const nodes = await q.tree(a.courseId);
      const path = [];
      const seen = new Set<string>();
      let current: string | undefined = a.contentId;
      while (current) {
        const node: BbContent | undefined = nodes.find((n) => n.id === current);
        if (!node || seen.has(current)) {
          q.gaps.add('Path incomplete or cyclic');
          break;
        }
        seen.add(node.id);
        const siblings = nodes.filter((n) => n.parentId === node.parentId);
        const index = siblings.indexOf(node);
        path.unshift({
          ...ref(node),
          sequential: node.inSequence,
          previous: siblings[index - 1]?.id,
          next: siblings[index + 1]?.id,
        });
        current = node.parentId;
      }
      return path;
    },
  ),
  report(
    'attachment_manifest',
    '¿Qué adjuntos hay en estos elementos y cuánto ocupan?',
    'content attachments',
    'Inventory attachment IDs, sizes, media types and configured size eligibility for up to twelve selected items. No downloads.',
    { ...course, contentIds: z.array(id).min(1).max(12) },
    { ...sample, contentIds: ['_4_1'] },
    async (q, a) =>
      q.across([...new Set(a.contentIds)], async (contentId) =>
        (await q.read('attachments/' + contentId, () => q.client.listAttachments(a.courseId, contentId))).map(
          (f) => ({
            contentId,
            attachmentId: f.id,
            name: f.fileName,
            type: f.mimeType,
            bytes: f.size,
            withinLimit: f.size == null ? null : f.size <= q.client.config.maxDownloadBytes,
          }),
        ),
      ),
  ),
  report(
    'reference_index',
    '¿Qué recursos externos cita el módulo y dónde?',
    'visible instructions and rich text',
    'Index web references by host and source item. No link visits, signed paths, credentials or query strings.',
    root,
    sample,
    async (q, a) =>
      (await q.tree(a.courseId, a.rootId)).flatMap((n) => {
        const links = extractLinks([text(n), n.body?.displayText, n.body?.rawText].join(' '));
        const hosts = links.flatMap((s) => {
          try {
            return [new URL(s).hostname];
          } catch {
            return [];
          }
        });
        return group(hosts, (h) => h).map(([host, urls]) => ({ ...ref(n), host, references: urls.length }));
      }),
  ),
  report(
    'duplicate_resources',
    '¿Dónde publicaron archivos con el mismo nombre?',
    'nested file metadata',
    'Group repeated normalized filenames and compare sizes and modification dates. Name matches do not prove identical bytes.',
    root,
    sample,
    async (q, a) => {
      const files = (await q.tree(a.courseId, a.rootId)).flatMap((n) => {
        const f = fileDetailOf(n);
        return f?.fileName
          ? [{ ...ref(n), filename: f.fileName, bytes: f.fileSize, modified: stamp(n.modifiedDate) }]
          : [];
      });
      return group(files, (f) => fold(f.filename.trim())).flatMap(([, g]) =>
        g.length > 1
          ? g.map((f) => ({
              ...f,
              occurrences: g.length,
              distinctKnownSizes: new Set(g.flatMap((f) => (f.bytes == null ? [] : [f.bytes]))).size,
            }))
          : [],
      );
    },
  ),
  report(
    'offline_budget',
    '¿Cuánto espacio reservar para descargar el módulo?',
    'embedded file metadata',
    'Sum known file bytes by format and flag unknown sizes and files exceeding the configured limit. Excludes separate attachments.',
    root,
    sample,
    async (q, a) => {
      const files = (await q.tree(a.courseId, a.rootId)).flatMap((n) => fileDetailOf(n) ?? []);
      return group(files, (f) => f.mimeType ?? 'unknown').map(([format, g]) => ({
        format,
        files: g.length,
        unknownSizes: g.filter((f) => f.fileSize == null).length,
        bytes: g.reduce((s, f) => s + (f.fileSize ?? 0), 0),
        aboveLimit: g.filter((f) => (f.fileSize ?? 0) > q.client.config.maxDownloadBytes).length,
      }));
    },
  ),
  report(
    'topic_map',
    '¿En qué módulos aparece cada tema de mi examen?',
    'titles + descriptions + instructions',
    'Cross-reference multiple study terms with module paths. Distinguish title and text evidence. Does not read question banks.',
    { ...root, topics: z.array(term).min(2).max(8) },
    { ...sample, topics: ['energía', 'laboratorio'] },
    async (q, a) =>
      (await q.tree(a.courseId, a.rootId))
        .filter((n) => !isContainer(n))
        .flatMap((n) => {
          const body = text(n);
          const hits = [...new Set(a.topics)].filter((t) => match(t, n.title, body));
          return hits.length ? [{ ...ref(n), hits, titleMatches: hits.filter((t) => match(t, n.title)) }] : [];
        })
        .sort((a, b) => b.hits.length - a.hits.length),
  ),
];
