import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BlackboardClient, type BbConversationMessage } from '../dist/client/index.js';
import type { RequestOptions } from '../dist/client/http.js';
import { BlackboardError } from '../dist/lib/errors.js';
import { readFullMessage } from '../dist/tools/messages.js';

// The general message tests cover the standard catalog. The restricted test overrides it.
process.env.BLACKBOARD_MCP_PROFILE = 'standard';

const input = { courseId: '_10_1', conversationId: '_20_1' };
const baseUrl = 'https://blackboard.example.invalid';
const coursePath = `/learn/api/v1/courses/${input.courseId}`;
const threadPath = `${coursePath}/conversations/${input.conversationId}`;
const messagesPath = `${threadPath}/messages`;
const messageId = '_31_1';
const authorId = '_42_1';
const authorPath = `/learn/api/v1/users/${authorId}`;

function fixture(respond: (request: RequestOptions) => unknown) {
  const requests: RequestOptions[] = [];
  const client = new BlackboardClient({
    json: async (request: RequestOptions) => {
      requests.push(request);
      if (request.path === coursePath) return { id: input.courseId, displayName: 'Ética' };
      return respond(request);
    },
  } as never, { baseUrl, pageSize: 50, maxDownloadBytes: 1024, allowWrites: false, extraHosts: [] });
  return { client, requests };
}

function singleMessage(message: BbConversationMessage, respond?: (request: RequestOptions) => unknown) {
  return fixture((request) => {
    if (request.path === messagesPath) return { results: [message], paging: { nextPage: '' } };
    if (respond) return respond(request);
    throw new Error(`Unexpected path ${request.path}`);
  });
}

test('Academic skips the messages endpoint when the thread is unread or read state is unknown', async (t) => {
  const previous = process.env.BLACKBOARD_MCP_PROFILE;
  process.env.BLACKBOARD_MCP_PROFILE = 'academic';
  t.after(() => {
    if (previous === undefined) delete process.env.BLACKBOARD_MCP_PROFILE;
    else process.env.BLACKBOARD_MCP_PROFILE = previous;
  });
  for (const unreadCount of [1, undefined]) {
    const { client, requests } = fixture((request) => {
      assert.equal(request.path, threadPath);
      return { id: input.conversationId, unreadCount };
    });
    await assert.rejects(readFullMessage(client, { ...input, messageId }), { code: 'FORBIDDEN' });
    assert.deepEqual(requests.map(({ path }) => path), [threadPath]);
  }
});

test('routes one message by its exact ID and returns the author, visible text and attachment metadata', async () => {
  const { client, requests } = singleMessage({
    id: messageId,
    conversationId: input.conversationId,
    authorId,
    createdDate: '2026-12-03T13:54:25-06:00',
    isRead: true,
    body: {
      displayText: '<p>Revisen la <a href="/bbcswebdav/guia.pdf?signature=hidden">guía de ética</a>.</p>' +
        '<p>La última oración es esta.</p>',
      rawText: 'Old preview',
    },
    attachments: [{ id: '_51_1', fileName: 'guia.pdf', mimeType: 'application/pdf', fileSize: 250 }],
  }, (request) => {
    if (request.path === threadPath) return {
      id: input.conversationId, courseId: input.courseId, subject: 'Lectura de esta semana',
      participants: [{ id: '_99_1', name: 'Otra persona' }],
    };
    if (request.path === authorPath) return { id: authorId, givenName: 'Inés', familyName: 'Pérez' };
    throw new Error(`Unexpected path ${request.path}`);
  });

  const result = await readFullMessage(client, { ...input, messageId });
  assert.equal(result.kind, 'message');
  assert.equal(result.messageId, messageId);
  assert.equal(result.course, 'Ética');
  assert.equal(result.isRead, true);
  assert.deepEqual(result.subject, { text: 'Lectura de esta semana', source: 'conversation.subject' });
  assert.deepEqual(result.author, { id: authorId, name: 'Inés Pérez', source: 'message.authorId+user.id' });
  assert.equal(result.createdDate.raw, '2026-12-03T13:54:25-06:00');
  assert.equal(result.createdDate.utc, '2026-12-03T19:54:25.000Z');
  assert.equal(result.createdDate.timeZone, 'UTC');
  assert.equal(result.body?.text, 'Revisen la guía de ética.\n\nLa última oración es esta.');
  assert.equal(result.body?.complete, true);
  assert.equal(result.body?.upstreamCompleteness, 'unverified');
  assert.equal(result.attachments.status, 'partial');
  assert.equal(result.attachments.embeddedReferences, 1);
  assert.deepEqual(result.attachments.items, [{ id: '_51_1', name: 'guia.pdf', mimeType: 'application/pdf', size: 250 }]);
  assert.doesNotMatch(JSON.stringify(result), /signature|hidden|Otra persona|Old preview/);
  assert.deepEqual(new Set(requests.map((request) => request.path)), new Set([messagesPath, coursePath, threadPath, authorPath]));
  assert.ok(requests.every((request) => (request.method ?? 'GET') === 'GET'));
});

test('paginates the thread IDs and searches the next page without changing unread state', async () => {
  const message = { id: messageId, isRead: false, subject: 'Asunto del mensaje', body: { rawText: 'Segunda página.' } };
  const { client, requests } = fixture((request) => {
    if (request.path === messagesPath && request.query?.offset === 0) {
      return { results: [{ id: '_30_1' }], paging: { nextPage: '?limit=1&offset=1' } };
    }
    if (request.path === messagesPath && request.query?.offset === 1) {
      return { results: [message], paging: { nextPage: '' } };
    }
    if (request.path === threadPath) return { id: input.conversationId, subject: 'Asunto del hilo' };
    throw new Error(`Unexpected path ${request.path}`);
  });

  const firstPage = await readFullMessage(client, { ...input, limit: 1 });
  assert.equal(firstPage.kind, 'thread');
  assert.equal(firstPage.nextOffset, 1);
  assert.deepEqual(firstPage.messages.map((item) => item.messageId), ['_30_1']);
  const secondPage = await readFullMessage(client, { ...input, offset: firstPage.nextOffset, limit: 1 });
  assert.equal(secondPage.kind, 'thread');
  assert.equal(secondPage.nextOffset, null);
  assert.equal(secondPage.messages[0]?.isRead, false);
  assert.doesNotMatch(JSON.stringify(secondPage), /Segunda página/);

  const detail = await readFullMessage(client, { ...input, messageId });
  assert.equal(detail.kind, 'message');
  assert.equal(detail.offset, 1);
  assert.equal(detail.isRead, false);
  assert.deepEqual(detail.subject, { text: 'Asunto del mensaje', source: 'message.subject' });
  assert.equal(detail.body?.text, 'Segunda página.');
  assert.equal(message.isRead, false);
  assert.deepEqual(requests.filter((request) => request.path === messagesPath).map((request) => request.query?.offset), [0, 1, 0, 1]);
  assert.ok(requests.every((request) => (request.method ?? 'GET') === 'GET'));
});

test('reads Ultra senderId and postDate and leaves conflicting sender IDs unverified', async () => {
  const message: BbConversationMessage = {
    id: messageId, senderId: authorId, postDate: '2026-12-03T19:54:25.000Z',
    subject: 'Mensaje de Ultra', body: { rawText: 'Texto y última oración.' }, isRead: true,
  };
  const { client, requests } = singleMessage(message, ({ path }) => {
    assert.equal(path, authorPath);
    return { id: authorId, givenName: 'Ana', familyName: 'López' };
  });
  const thread = await readFullMessage(client, input);
  assert.equal(thread.kind, 'thread');
  assert.equal(thread.messages[0]?.authorId, authorId);
  assert.equal(thread.messages[0]?.createdDate.utc, message.postDate);

  const detail = await readFullMessage(client, { ...input, messageId });
  assert.equal(detail.kind, 'message');
  assert.deepEqual(detail.author, { id: authorId, name: 'Ana López', source: 'message.senderId+user.id' });
  assert.equal(detail.createdDate.utc, message.postDate);

  message.authorId = '_99_1';
  const conflict = await readFullMessage(client, { ...input, messageId });
  assert.equal(conflict.kind, 'message');
  assert.deepEqual(conflict.author, { id: null, name: null, source: null });
  assert.equal(requests.filter(({ path }) => path === authorPath).length, 1);
});

test('reconstructs more than 1,500 characters with exact Unicode boundaries, whitespace and final sentence', async () => {
  const rawText = 'a'.repeat(1599) + '🎓\n\n  Ñ: última oración íntegra.';
  const message = { id: messageId, subject: 'Mensaje largo', body: { rawText } };
  const { client } = singleMessage(message);
  const first = await readFullMessage(client, { ...input, messageId, limit: 1600 });
  assert.equal(first.kind, 'message');
  assert.ok(first.body?.nextCursor);
  assert.equal(first.body.text, 'a'.repeat(1599) + '🎓');
  assert.equal(first.body.end, 1600);
  assert.equal(first.body.complete, false);
  assert.equal(first.body.truncated, true);

  const second = await readFullMessage(client, { ...input, messageId, cursor: first.body.nextCursor });
  assert.equal(second.kind, 'message');
  assert.equal(second.body?.start, 1600);
  assert.equal(second.body?.text, '\n\n  Ñ: última oración íntegra.');
  assert.equal(second.body?.nextCursor, null);
  assert.equal(second.body?.totalCodePoints, Array.from(rawText).length);
  assert.equal(second.body?.revision, first.body.revision);
  assert.equal(first.body.text + second.body?.text, rawText);

  message.body.rawText += ' Editado.';
  await assert.rejects(() => readFullMessage(client, { ...input, messageId, cursor: first.body?.nextCursor ?? undefined }),
    { code: 'BAD_INPUT' });
});

test('does not substitute a conversation member, preview or inferred timestamp for absent message fields', async () => {
  const { client, requests } = singleMessage({ id: messageId, createdDate: '2026-12-03T13:54:25' }, (request) => {
    if (request.path === threadPath) return {
      id: input.conversationId, title: 'Título', lastMessagePreview: 'Vista previa no íntegra',
      participants: [{ id: authorId, name: 'Nombre ajeno' }],
    };
    throw new Error(`Unexpected path ${request.path}`);
  });
  const result = await readFullMessage(client, { ...input, messageId });
  assert.equal(result.kind, 'message');
  assert.deepEqual(result.author, { id: null, name: null, source: null });
  assert.deepEqual(result.createdDate, { raw: '2026-12-03T13:54:25', utc: null, local: null, timeZone: null });
  assert.equal(result.bodyStatus, 'unavailable');
  assert.equal(result.body, null);
  assert.deepEqual(result.attachments, { status: 'unavailable', items: [], embeddedReferences: 0 });
  assert.equal(result.isRead, null);
  assert.doesNotMatch(JSON.stringify(result), /Vista previa|Nombre ajeno/);
  assert.ok(requests.every((request) => !request.path.startsWith('/learn/api/v1/users/')));
});

test('uses the exact course roster identity when the direct author lookup does not match', async () => {
  const { client } = singleMessage({ id: messageId, subject: '', authorId, attachments: [] }, (request) => {
    if (request.path === authorPath) return { id: '_99_1', givenName: 'Incorrecto' };
    if (request.path === `${coursePath}/memberships`) return { results: [
      { userId: '_99_1', courseId: input.courseId, user: { id: '_99_1', givenName: 'Otro profesor' } },
      { userId: authorId, courseId: input.courseId, user: { id: authorId, givenName: 'José', familyName: 'Díaz' } },
    ] };
    throw new Error(`Unexpected path ${request.path}`);
  });
  const result = await readFullMessage(client, { ...input, messageId });
  assert.equal(result.kind, 'message');
  assert.equal(result.author.name, 'José Díaz');
  assert.equal(result.author.source, 'message.authorId+courseMembership.userId');
  assert.deepEqual(result.attachments, { status: 'reported', items: [], embeddedReferences: 0 });
});

test('stops on invalid thread paging and reports session failure from the message read', async () => {
  const badPaging = fixture(() => ({
    results: [{ id: '_30_1' }], paging: { nextPage: 'https://unrelated.example.invalid/messages?offset=1' },
  }));
  await assert.rejects(() => readFullMessage(badPaging.client, { ...input, messageId }), { code: 'UPSTREAM' });
  assert.deepEqual(badPaging.requests.map((request) => request.path), [messagesPath]);

  const partial = fixture((request) => {
    if (request.path === threadPath) return { id: input.conversationId, subject: 'Tema' };
    return {
      results: [{ id: messageId, subject: 'Tema', body: { rawText: 'Mensaje íntegro.' } }],
      paging: { nextPage: 'https://unrelated.example.invalid/messages?offset=1' },
    };
  });
  const firstPage = await readFullMessage(partial.client, input);
  assert.equal(firstPage.kind, 'thread');
  assert.equal(firstPage.nextOffset, null);
  assert.equal(firstPage.paginationError, 'INVALID_CONTINUATION');
  assert.equal(firstPage.messages[0]?.messageId, messageId);
  const found = await readFullMessage(partial.client, { ...input, messageId });
  assert.equal(found.kind, 'message');
  assert.equal(found.body?.text, 'Mensaje íntegro.');
  assert.ok(partial.requests.every((request) => !request.path.includes('unrelated.example.invalid')));

  const expired = fixture(() => { throw new BlackboardError('SESSION_EXPIRED', 'Synthetic expiration'); });
  await assert.rejects(() => readFullMessage(expired.client, { ...input, messageId }), { code: 'SESSION_EXPIRED' });
  assert.deepEqual(expired.requests.map((request) => request.path), [messagesPath]);
});
