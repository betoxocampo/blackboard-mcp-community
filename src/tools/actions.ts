import { academicActionsEnabled } from '../config.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { displayName } from '../client/index.js';
import { expand } from '../client/endpoints.js';
import { BlackboardError, toBlackboardError } from '../lib/errors.js';
import { claim, finish, followups, pending, prepare, requireCondition, store, track } from '../lib/academic-store.js';
import { getClient, guard } from './helpers.js';
import { chatFile, receiveFile, stage } from './documents.js';
import { assignment, bbId, communication, deliver, identity, inspect, navigation, type Action } from './delivery.js';
import { messageInput, readFullMessage } from './messages.js';

const read = { readOnlyHint: true, openWorldHint: true };
const local = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const reply = (data: object) => ({
  structuredContent: { ...data },
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
});

async function context() {
  const client = await getClient();
  requireCondition(client.config.allowWrites, 'Las acciones del perfil académico están desactivadas.');
  return { client, ...(await identity(client)) };
}

export async function preview(input: Action) {
  const { client, owner, userId } = await context();
  const view = await inspect(client, owner, userId, input);
  const target =
    input.courseId +
    '/' +
    ('contentId' in input
      ? 'task/' + input.contentId
      : input.conversationId
        ? 'thread/' + input.conversationId
        : input.forumId
          ? 'forum/' + input.forumId
          : 'user/' + input.recipientId);
  const deadline = view.destination.kind === 'assignment' ? view.destination.file?.expiresAt : undefined;
  return reply(prepare(owner, view.destination.kind, target, view, deadline ? Date.parse(deadline) : undefined));
}

// Receipts are authoritative only for the exact verified attempt. Conversation
// metadata may show activity but cannot attribute it to this send.
export async function reconcile(client: Awaited<ReturnType<typeof getClient>>, owner: string, actionId: string) {
  const row = store(db => db.prepare(
    "SELECT kind,result FROM actions WHERE owner=? AND id=? AND state IN ('uncertain','sending')"
  ).get(owner,actionId));
  if (!row?.result) return { status: 'manual_review' };
  const ref = JSON.parse(String(row.result));
  try {
    const courseId = bbId.parse(ref.courseId);
    if (row.kind==='assignment') {
      const attemptId = bbId.parse(ref.attemptId);
      const attempt = await client.getAttempt(courseId,attemptId);
      const receipt = attempt.attemptReceipt;
      if (attempt.id===attemptId && receipt?.receiptId && !attempt.submissionHasFilePartsWithErrors &&
          attempt.status!=='IN_PROGRESS') {
        const proof = { ...ref, receiptId: receipt.receiptId, submittedAt: receipt.submissionDate,
          late: receipt.lateSubmission, recovered: true };
        store(db=>db.prepare(
          "UPDATE actions SET state='confirmed',result=? WHERE owner=? AND id=? AND state IN ('sending','uncertain') AND result=?"
        ).run(JSON.stringify(proof),owner,actionId,String(row.result)));
        return { status:'confirmed', ...proof };
      }
      return { status:'unverified', attemptId, observed:attempt.status };
    }
    if (row.kind==='forum') {
      const forum = bbId.parse(ref.forumId);
      const posts = ref.parentId ? await client.listForumReplies(courseId,forum,bbId.parse(ref.parentId)) :
        await client.listForumMessages(courseId,forum);
      return { status:'manual_review', observedPosts:posts.length };
    }
    const threads = await client.listConversations(courseId,{limit:100});
    return { status:'manual_review', threadSeen:ref.conversationId ?
      threads.some(t=>t.id===ref.conversationId) : null };
  } catch (error) {
    return { status:'unverified', code:toBlackboardError(error).code };
  }
}

export async function execute(actionId: string) {
  const { client, owner, userId } = await context();
  const payload = pending(owner, actionId);
  const { input } = JSON.parse(payload) as { input: Action };
  const current = await inspect(client, owner, userId, input);
  requireCondition(
    payload === JSON.stringify(current),
    'Cambió el destino o la tarea. Solicita una nueva vista previa.',
  );
  claim(owner, actionId, payload);
  let result;
  try {
    result = await deliver(client, owner, actionId, current);
  } catch (error) {
    finish(owner, actionId);
    const observed = await reconcile(client, owner, actionId);
    if (observed.status==='confirmed') return reply({actionId,...observed});
    const code = error instanceof BlackboardError ? error.code : 'UNVERIFIED';
    throw new BlackboardError(
      'UPSTREAM',
      'Resultado sin confirmar (' + code + '). Revisa el hilo o el intento en Blackboard. No repitas el envío.',
    );
  }
  finish(owner, actionId, result);
  let trackingSaved: boolean | undefined;
  if ('conversationId' in result && result.conversationId) {
    try {
      track(owner, input.courseId, result.conversationId, 'waiting', new Date(Date.now() + 3 * 86400000).toISOString());
      trackingSaved = true;
    } catch {
      trackingSaved = false;
    }
  }
  return reply({ actionId, status: 'confirmed', ...result, trackingSaved });
}

export function registerActions(server: McpServer) {
  server.registerTool(
    'bb_check_assessment',
    {
      description:
        'Check backtracking, delivery, timer and attempt limits BEFORE starting. Never opens an attempt. Unknown means verify manually.',
      inputSchema: { courseId: bbId, contentId: bbId },
      annotations: read,
    },
    guard('bb_check_assessment', async ({ courseId, contentId }) =>
      reply(navigation(await (await getClient()).getContent(courseId, contentId))),
    ),
  );

  if (!academicActionsEnabled()) return;

  server.registerTool(
    'bb_open_message',
    {
      description:
        'Open even an unread thread or message when requested. May mark read. Use bb_get_full_message for already-read mail.',
      inputSchema: messageInput,
      annotations: write,
    },
    guard('bb_open_message', async (input) => reply(await readFullMessage((await context()).client, input, true))),
  );
  server.registerTool(
    'bb_mark_message_read',
    {
      description: 'Mark one specific message as read in Blackboard.',
      inputSchema: { courseId: bbId, conversationId: bbId, messageId: bbId },
      annotations: { ...write, idempotentHint: true },
    },
    guard('bb_mark_message_read', async (ids) => {
      const { client } = await context();
      await client.http.request({ method: 'PATCH', path: expand('conversationMessage', ids), body: { isRead: true } });
      return reply({ ...ids, status: 'read_update_accepted' });
    }),
  );

  server.registerTool(
    'bb_find_recipient',
    {
      description:
        'Find the intended Blackboard recipient by name within a course. Confirm ambiguous names with the owner.',
      inputSchema: { courseId: bbId, name: z.string().trim().min(3).max(120) },
      annotations: read,
    },
    guard('bb_find_recipient', async ({ courseId, name }) => {
      const { client, userId } = await context();
      const normalize = (s: string) => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
      const roster = await client.listRoster(courseId, { limit: 1000 });
      const matches = roster.flatMap((m) => {
        if (!m.user || m.user.id === userId) return [];
        const label = displayName(m.user);
        if (!normalize(label).includes(normalize(name))) return [];
        return [
          {
            recipientId: m.user.id,
            name: label,
            instructor: m.courseRole?.isActAsInstructor === true || m.role === 'P',
          },
        ];
      });
      return reply({ matches: matches.slice(0, 10), partial: matches.length > 10 || roster.length >= 1000 });
    }),
  );
  server.registerTool(
    'bb_prepare_message',
    {
      description:
        'Preview a new private message, thread reply, public forum post or forum reply. Provide exactly one of recipientId, conversationId, forumId. No send. Show exact preview and ask the owner.',
      inputSchema: communication,
      annotations: write,
    },
    guard('bb_prepare_message', preview),
  );
  server.registerTool(
    'bb_stage_document',
    {
      description:
        'Cache the exact exported PDF or DOCX for one hour and return a short text preview and SHA-256. Use the actual ChatGPT attachment, never a document edit URL. No upload to Blackboard.',
      inputSchema: { file: chatFile, filename: z.string().optional() },
      annotations: write,
      _meta: { 'openai/fileParams': ['file'] },
    },
    guard('bb_stage_document', async ({ file, filename }) => {
      const { owner } = await context();
      return reply(await stage(owner, file.file_name ?? filename ?? '', await receiveFile(file)));
    }),
  );
  server.registerTool(
    'bb_prepare_assignment',
    {
      description:
        'Preview an individual assignment with staged documentId and/or plain text. No Blackboard writes. Show original file for review, excerpt, name, size, course and assignment. Ask for approval.',
      inputSchema: assignment,
      annotations: write,
    },
    guard('bb_prepare_assignment', preview),
  );

  server.registerTool(
    'bb_confirm_action',
    {
      description:
        'SEND or SUBMIT one immutable preview. Only after showing exact content, destination and file and receiving explicit owner approval in a NEW chat turn. Never on a schedule. Never retry an uncertain result.',
      inputSchema: {
        actionId: z.uuid(),
        confirm: z.literal(true).describe('The owner approved this specific preview in a subsequent message.'),
      },
      annotations: { ...write, destructiveHint: true, idempotentHint: false },
    },
    guard('bb_confirm_action', async ({ actionId }) => execute(actionId)),
  );

  server.registerTool(
    'bb_cancel_action',
    {
      description: 'Cancel a pending preview without sending anything.',
      inputSchema: { actionId: z.uuid() },
      annotations: local,
    },
    guard('bb_cancel_action', async ({ actionId }) => {
      const { owner } = await context();
      const result = store((db) =>
        db
          .prepare("UPDATE actions SET state='cancelled',payload=NULL WHERE owner=? AND id=? AND state='pending'")
          .run(owner, actionId),
      );
      return reply({ cancelled: result.changes === 1 });
    }),
  );
  server.registerTool(
    'bb_action_history',
    {
      description:
        'Check recent previews, delivery status and receipts without sending again. Uncertain or sending requires checking Blackboard.',
      inputSchema: { actionId: z.uuid().optional(),
        reconcile: z.boolean().optional().describe('With actionId, recheck an uncertain receipt by read only. Never resends.') },
      annotations: { ...read, readOnlyHint: false, destructiveHint:false },
    },
    guard('bb_action_history', async ({ actionId, reconcile: check }) => {
      const { client, owner } = await context();
      requireCondition(!check || actionId, 'Indica la acción que deseas verificar.');
      const observation = check && actionId ? await reconcile(client, owner, actionId) : undefined;
      const rows = store((db) =>
        db
          .prepare(
            `SELECT id,kind,target,state,created,expires,result FROM actions
      WHERE owner=? AND (? IS NULL OR id=?) ORDER BY created DESC LIMIT 30`,
          )
          .all(owner, actionId ?? null, actionId ?? null),
      );
      return reply({ observation, actions: rows.map((r) => ({ ...r, result: r.result ? JSON.parse(String(r.result)) : null })) });
    }),
  );
  server.registerTool(
    'bb_track_conversation',
    {
      description: 'Save follow-up state and optional reminder date locally. No outbound message.',
      inputSchema: {
        courseId: bbId,
        conversationId: bbId,
        state: z.enum(['needs_reply', 'waiting', 'follow_up', 'resolved', 'informational']),
        due: z.iso.datetime({ offset: true }).optional(),
      },
      annotations: local,
    },
    guard('bb_track_conversation', async ({ courseId, conversationId, state, due }) => {
      const { owner, client } = await context();
      client.http.invalidate();
      track(owner, courseId, conversationId, state, due ? new Date(due).toISOString() : undefined);
      return reply({ courseId, conversationId, state, due });
    }),
  );
  server.registerTool(
    'bb_followups',
    {
      description: 'List tracked conversations and reminder dates. The daily summary also includes open follow-ups.',
      inputSchema: { includeClosed: z.boolean().optional(), offset: z.number().int().nonnegative().optional() },
      annotations: read,
    },
    guard('bb_followups', async ({ includeClosed, offset = 0 }) => {
      const rows = followups((await context()).owner, includeClosed);
      return reply({ items: rows.slice(offset, offset + 100), total: rows.length });
    }),
  );
}
