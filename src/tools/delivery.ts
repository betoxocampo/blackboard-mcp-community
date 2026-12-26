import { z } from 'zod';
import {
  displayName,
  type BlackboardClient,
  type BbUser,
  type Paged,
  type BbConversation,
  type BbAttemptFile,
} from '../client/index.js';
import { expand } from '../client/endpoints.js';
import { assignmentBriefOf } from '../lib/brief.js';
import { checkpoint, digest, ownerKey, requireCondition } from '../lib/academic-store.js';
import { documentById, limitedBytes } from './documents.js';

export const bbId = z.string().regex(/^_\d+_\d+$/);
const body = z.string().trim().min(1).max(12000);
export const communication = {
  courseId: bbId,
  text: body,
  recipientId: bbId.optional().describe('New private message to one roster user.'),
  conversationId: bbId.optional().describe('Reply to all participants in this existing thread.'),
  forumId: bbId.optional().describe('Post to this course forum.'),
  parentId: bbId.optional().describe('Only for a forum reply.'),
};
export const assignment = {
  courseId: bbId,
  contentId: bbId,
  documentId: z.uuid().optional().describe('PDF or DOCX from bb_stage_document.'),
  text: body.optional(),
};
const messageSchema = z.strictObject(communication);
const assignmentSchema = z.strictObject(assignment);
export type Action = z.infer<typeof messageSchema> | z.infer<typeof assignmentSchema>;
type Client = BlackboardClient;

export async function identity(client: Client) {
  const me = await client.http.json<BbUser>({ path: expand('self') });
  requireCondition(me?.id && me.id === (await client.selfId()), 'No se pudo verificar la cuenta.');
  return { userId: me.id, owner: ownerKey(client.config.baseUrl, me.id) };
}

export function navigation(item: Awaited<ReturnType<Client['getContent']>>) {
  const brief = assignmentBriefOf(item);
  const flag = brief?.backtrackingProhibited;
  return {
    title: brief?.title ?? item.title,
    delivery: brief?.deliveryType ?? null,
    backtracking: flag === true ? 'prohibited' : flag === false ? 'allowed' : 'unknown',
    warning:
      flag === true
        ? 'No puedes volver. Revisa cada respuesta antes de avanzar.'
        : flag === false
          ? 'La configuración permite retroceder. Comprueba el tiempo disponible.'
          : 'No se confirmó el retroceso. Verifica las instrucciones antes de iniciar.',
    timerCompletion: brief?.timer ?? null,
    timeLimit: brief?.timeLimit ?? null,
    attempts: brief?.attemptsAllowed ?? null,
    password: brief?.requiresPassword ?? null,
    secureBrowser: brief?.requiresSecureBrowser ?? null,
    webcam: brief?.requiresWebcam ?? null,
    due: brief?.dueDate ?? null,
  };
}

async function inspectAssignment(client: Client, owner: string, input: z.infer<typeof assignmentSchema>) {
  const { courseId, contentId, text, documentId } = input;
  const item = await client.getContent(courseId, contentId);
  const brief = assignmentBriefOf(item);
  const test = item.contentDetail?.['resource/x-bb-asmt-test-link']?.test as
    | {
        assessment?: { subtype?: string; type?: string; questionCount?: number };
        gradingColumn?: { id?: string };
        deploymentSettings?: { timeLimit?: number };
      }
    | undefined;
  const columnId = test?.gradingColumn?.id;
  requireCondition(
    item.id === contentId &&
      (!item.courseId || item.courseId === courseId) &&
      test?.assessment?.type === 'Test' &&
      test.assessment.subtype === 'Assignment' &&
      columnId &&
      brief &&
      !item.isGroupContent &&
      test.assessment.questionCount === 0 &&
      !test.deploymentSettings?.timeLimit &&
      !brief.requiresPassword &&
      !brief.requiresSecureBrowser &&
      !brief.requiresWebcam &&
      !brief.backtrackingProhibited &&
      brief.deliveryType !== 'Item' &&
      (!brief.timer || /^(none|continual)$/i.test(brief.timer)),
    'Solo se admiten tareas individuales identificadas, sin preguntas, temporizador ni restricciones especiales.',
  );
  bbId.parse(columnId);
  requireCondition(
    (text || documentId) && (!text || brief.allowsText) && (!documentId || brief.allowsFiles),
    'Verifica los formatos permitidos por la tarea.',
  );
  const column = await client.getGradeColumn(courseId, columnId);
  requireCondition(
    column.id === columnId && (!column.courseId || column.courseId === courseId) &&
      !column.deleted && column.visible !== false &&
      (!column.contentId || column.contentId === contentId) &&
      column.scoreProviderHandle === 'resource/x-bb-assessment',
    'La columna de calificación no coincide.',
  );
  const due = brief.dueDate ?? column.dueDate;
  requireCondition(!due || (Number.isFinite(Date.parse(due)) &&
    (!brief.dueDate || !column.dueDate || Date.parse(brief.dueDate) === Date.parse(column.dueDate)) &&
    (Date.parse(due) > Date.now() || !(brief.lateAttemptsBlocked || brief.dueDateEnforced || column.enforceDueDate))),
    'Fecha contradictoria, no válida o vencida con restricción.');
  const prior = await client.getSubmissionStatus(courseId, columnId);
  requireCondition(
    prior.submitted === false && !prior.draft && !prior.attemptId && (!prior.status || prior.status === 'NOT_ATTEMPTED'),
    'Ya hay una entrega, borrador o intento. Revísalo en Blackboard.',
  );
  const file = documentId ? documentById(owner, documentId).metadata : undefined;
  return {
    kind: 'assignment' as const,
    columnId,
    title: brief.title,
    due,
    late: due ? Date.parse(due) < Date.now() : null,
    attempts: brief.attemptsAllowed,
    file,
    revision: digest(JSON.stringify([item.modifiedDate, brief, column.enforceDueDate, column.multipleAttempts])),
    warning: 'Se iniciará un intento y se entregará para calificación.',
  };
}

async function inspectMessage(client: Client, userId: string, input: z.infer<typeof messageSchema>) {
  const { courseId, recipientId, conversationId, forumId, parentId } = input;
  requireCondition(
    [recipientId, conversationId, forumId].filter(Boolean).length === 1 && (!parentId || forumId),
    'Selecciona solo un destino. parentId es exclusivo de foros.',
  );
  if (recipientId) {
    const recipient = (await client.listRoster(courseId, { limit: 1000 })).find((m) => m.user?.id === recipientId);
    requireCondition(
      recipient?.user && recipientId !== userId,
      'No se encontró al destinatario en la lista del curso.',
    );
    return { kind: 'message' as const, recipient: displayName(recipient.user) };
  }
  if (conversationId) {
    const ids = { courseId, conversationId };
    const thread = await client.http.json<BbConversation & { canBeRepliedTo?: boolean; participantIds?: string[] }>({
      path: expand('conversation', ids),
    });
    requireCondition(
      thread.id === conversationId && (!thread.courseId || thread.courseId === courseId) && thread.canBeRepliedTo === true,
      'El hilo no permite respuestas o faltan permisos.',
    );
    const page = await client.http.json<Paged<BbUser>>({
      path: expand('conversationParticipants', ids),
      query: { limit: 100 },
    });
    const people = page.results
      .filter((p) => p.id !== userId)
      .map((p) => ({ id: bbId.parse(p.id), name: displayName(p) }))
      .sort((a, b) => a.id.localeCompare(b.id));
    requireCondition(
      people.length &&
        !page.paging?.nextPage &&
        (page.paging?.count ?? 0) <= page.results.length &&
        (!thread.participantIds ||
          (thread.participantIds.every((id) => id === userId || people.some((p) => p.id === id)) &&
           people.every(p => thread.participantIds!.includes(p.id)))),
      'No se pudo verificar la lista completa de participantes.',
    );
    return {
      kind: 'reply' as const,
      subject: thread.subject ?? thread.title,
      participants: people,
      updated: thread.updatedDate ?? thread.modifiedDate,
      count: thread.totalCount ?? thread.messageCount,
    };
  }
  const path = expand('forumMessages', { courseId, forumId: forumId! });
  const forum = await client.http.json<{ id: string; name?: string; title?: string }>({
    path: path.replace(/\/messages$/, ''),
  });
  requireCondition(forum.id === forumId, 'No se pudo verificar el foro.');
  const parent = parentId
    ? await client.http.json<{ id: string; subject?: string; modifiedDate?: string }>({ path: path + '/' + parentId })
    : undefined;
  requireCondition(!parentId || parent?.id === parentId, 'No se pudo verificar la publicación.');
  return {
    kind: 'forum' as const,
    forum: forum.name ?? forum.title,
    parent: parent?.subject,
    updated: parent?.modifiedDate,
    warning: 'Publicación visible para la audiencia del foro. Puede ser evaluable.',
  };
}

export async function inspect(client: Client, owner: string, userId: string, input: Action) {
  const course = await client.getCourse(input.courseId);
  requireCondition(course.id === input.courseId && course.isAvailable !== false && !course.isClosed, 'Curso no disponible.');
  const destination =
    'contentId' in input
      ? await inspectAssignment(client, owner, assignmentSchema.parse(input))
      : await inspectMessage(client, userId, messageSchema.parse(input));
  return { course: course.name, userId, input, destination };
}

function richText(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/\r?\n/g, '<br>');
}

async function submit(client: Client, owner: string, actionId: string, input: z.infer<typeof assignmentSchema>, columnId: string) {
  const { courseId, documentId } = input;
  const text = richText(input.text ?? '');
  const file = documentId ? documentById(owner, documentId) : undefined;
  let files: BbAttemptFile[] = [];
  if (file) {
    const form = new FormData();
    const { name, mime, size } = file.metadata;
    form.append('file', new Blob([file.bytes], { type: mime }), name);
    const upload = await client.http.json<BbAttemptFile>({
      method: 'POST',
      path: '/learn/api/v1/files',
      query: { expand: 'mimeType,isMedia' },
      body: form,
    });
    requireCondition(upload?.fileLocation && upload.fileName === name && (upload.fileSize === undefined || upload.fileSize === size) && !upload.hasErrors, 'No se verificó la carga.');
    files = [{ fileLocation: upload.fileLocation, fileName: name, mimeType: mime, fileSize: size }];
  }
  const draft = await client.createDraftAttempt(courseId, columnId);
  const attemptId = bbId.parse(draft.id);
  requireCondition(
    draft.status === 'IN_PROGRESS' &&
      (!draft.courseId || draft.courseId === courseId) && (!draft.userId || draft.userId === await client.selfId()) && !draft.groupAttemptId &&
      !draft.studentSubmissionFiles?.length &&
      !draft.studentSubmission?.rawText &&
      !draft.toolAttemptDetail?.['resource/x-bb-assessment']?.questionAttempts?.length,
    'El intento no está vacío.',
  );
  await client.writeAttempt(courseId, attemptId, { text, files, submit: false });
  const saved = await client.getAttempt(courseId, attemptId);
  files = saved.studentSubmissionFiles ?? [];
  requireCondition(
    saved.id === attemptId &&
      saved.status === 'IN_PROGRESS' &&
      !saved.submissionHasFilePartsWithErrors &&
      (saved.studentSubmission?.rawText ?? '') === text &&
      files.length === (file ? 1 : 0),
    'El borrador no coincide.',
  );
  if (file) {
    const attachment = files[0]!;
    requireCondition(!attachment.hasErrors && attachment.fileName === file.metadata.name, 'El archivo no coincide.');
    const path = client.attemptFileDownloadPath(courseId, columnId, attemptId, bbId.parse(attachment.id));
    const bytes = await limitedBytes((await client.http.request({ path })).body);
    requireCondition(digest(bytes) === file.metadata.sha256, 'El documento recuperado difiere del autorizado.');
  }
  // Persist only the exact verified draft reference before crossing the final
  // write boundary. A crash after this point permits a read, never a replay.
  checkpoint(owner, actionId, { courseId, columnId, attemptId, sha256: file?.metadata.sha256 });
  const result = await client.writeAttempt(courseId, attemptId, { text, files, submit: true });
  const receipt = result.attemptReceipt;
  requireCondition(
    result.id === attemptId && receipt?.receiptId && !result.submissionHasFilePartsWithErrors,
    'No se pudo verificar el comprobante.',
  );
  return {
    attemptId,
    receiptId: receipt.receiptId,
    submittedAt: receipt.submissionDate,
    late: receipt.lateSubmission,
    sha256: file?.metadata.sha256,
  };
}

export async function deliver(client: Client, owner: string, actionId: string, preview: Awaited<ReturnType<typeof inspect>>) {
  const { input, destination } = preview;
  if ('contentId' in input) {
    requireCondition(destination.kind === 'assignment', 'Tipo incorrecto.');
    return submit(client, owner, actionId, input, destination.columnId);
  }
  const { courseId, conversationId, recipientId, forumId, parentId } = input;
  const body = { rawText: richText(input.text) };
  const path = forumId
    ? expand('forumMessages', { courseId, forumId })
    : conversationId
      ? expand('conversationMessages', { courseId, conversationId })
      : expand('conversations', { courseId });
  const data = forumId
    ? { body, forumId, parentId: parentId ?? '{unset id}', isAvailable: true, isAnonymous: false }
    : conversationId
      ? { body, isRead: false, subject: '' }
      : { participantIds: [recipientId], messages: [{ body }], canBeRepliedTo: true };
  checkpoint(owner, actionId, {courseId,conversationId,forumId,parentId});
  const result = await client.http.json<{ id: string; conversationId?: string; forumId?: string }>({
    method: 'POST',
    path,
    body: data,
    query: forumId ? {} : { sendEmailToParticipants: false },
  });
  const id = bbId.parse(result.id);
  requireCondition(
    (!result.conversationId || result.conversationId === conversationId || result.conversationId === id) &&
      (!result.forumId || result.forumId === forumId),
    'Respuesta inesperada.',
  );
  return { id, conversationId: forumId ? undefined : (conversationId ?? id), forumId };
}
