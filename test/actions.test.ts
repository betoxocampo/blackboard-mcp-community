import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Session, createServer, saveConfig } from '../dist/index.js';
import { navigation } from '../dist/tools/delivery.js';
import { claim, pending, prepare, store } from '../dist/lib/academic-store.js';
import { pdfWithText, zipXml } from './doc-fixtures.ts';

const handler = 'resource/x-bb-asmt-test-link';
const courseId = '_10_1',
  contentId = '_20_1',
  recipientId = '_30_1',
  conversationId = '_40_1',
  forumId = '_50_1';
const item = (flag?: boolean) => ({
  id: contentId,
  contentHandler: handler,
  contentDetail: {
    [handler]: {
      test: {
        assessment: { type: 'Test', subtype: 'Assignment', questionCount: 0, title: 'Trabajo' },
        gradingColumn: { id: '_60_1' },
        deploymentSettings: { allowFileSubmission: true, allowTextSubmission: true, isBacktrackingProhibited: flag },
      },
    },
  },
});
test('navigation preserves unknown rather than assuming backtracking', () => {
  assert.deepEqual(
    [true, false, undefined].map((v) => navigation(item(v)).backtracking),
    ['prohibited', 'allowed', 'unknown'],
  );
});
test('Academic actions through MCP with synthetic Blackboard and ChatGPT attachments', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'actions-'));
  const baseUrl = 'https://synthetic.invalid';
  Object.assign(process.env, {
    BLACKBOARD_MCP_PROFILE: 'academic',
    BLACKBOARD_MCP_HOME: home,
    BLACKBOARD_MCP_ACADEMIC_ACTIONS: '1',
  });
  saveConfig({ baseUrl });
  await (await Session.fromCookieHeader(baseUrl, 'JSESSIONID=fixture')).persist();
  const pdf = Buffer.from(pdfWithText('Entrega de prueba'));
  const docx = zipXml({
    'word/document.xml':
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Reporte</w:t></w:r></w:p></w:body></w:document>',
  });
  let recipient = 'Profesor',
    corrupt = true,
    failPost = false, lost = false, posted = false;
  const writes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    if (input.hostname === 'files.oaiusercontent.com') return new Response(input.pathname === '/pdf' ? pdf : docx);
    assert.equal(input.origin, baseUrl);
    const path = input.pathname.replace('/learn/api/v1', '').replace('/courses/' + courseId, '');
    if (init.method !== 'GET') writes.push(init.method + ' ' + path);
    if (path === '/users/me') return Response.json({ id: '_1_1' });
    if (!path) return Response.json({ id: courseId, name: 'Materia' });
    if (path === '/memberships')
      return Response.json({ results: [{ user: { id: recipientId, givenName: recipient } }] });
    if (path === '/conversations')
      return failPost ? new Response('', { status: 503 }) : Response.json({ id: conversationId });
    if (path === '/conversations/' + conversationId) return Response.json({ id: conversationId, canBeRepliedTo: true });
    if (path.endsWith('/participants')) return Response.json({ results: [{ id: recipientId, givenName: recipient }] });
    if (path.endsWith('/forums/' + forumId)) return Response.json({ id: forumId, name: 'Foro' });
    if (path.endsWith('/messages')) return Response.json({ id: '_90_1' });
    if (path.endsWith('/messages/_90_1')) return Response.json({ id: '_90_1', subject: 'Tema' });
    if (path.startsWith('/contents/')) return Response.json(item(false));
    if (path.endsWith('/columns/_60_1'))
      return Response.json({ id: '_60_1', scoreProviderHandle: 'resource/x-bb-assessment' });
    if (path.endsWith('/grades')) return Response.json({ results: [] });
    if (path === '/files') {
      assert.ok(init.body instanceof FormData);
      assert.equal((init.body.get('file') as File).size, pdf.length);
      return Response.json({ fileLocation: 'temp', fileName: 'test.pdf' });
    }
    const draft = { id: '_70_1', status: 'IN_PROGRESS' };
    if (path.endsWith('/attempts')) return Response.json(draft);
    if (path.endsWith('/download')) return new Response(corrupt ? Buffer.from('err') : pdf);
    if (path.endsWith('/attempts/_70_1')) {
      if (init.method === 'PATCH') {
        const request = JSON.parse(String(init.body));
        assert.equal(request.studentSubmissionFiles.length, 1);
        if (request.status === 'NEEDS_GRADING') {
          posted = true;
          if (lost) throw Object.assign(new Error('disconnected'), {code:'ECONNRESET'});
          return Response.json({ id: draft.id, attemptReceipt: { receiptId: 'receipt' } });
        }
      }
      if (lost && posted) return Response.json({id:draft.id,status:'NEEDS_GRADING',attemptReceipt:{receiptId:'recovered'}});
      return Response.json({ ...draft, studentSubmissionFiles: [{ fileName: 'test.pdf', id: '_80_1' }] });
    }
    throw Error('unexpected ' + path);
  });
  const mcp = createServer(),
    consumer = new Client({ name: 'test', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await mcp.connect(remote);
  await consumer.connect(local);
  t.after(async () => {
    await consumer.close();
    await mcp.close();
    rmSync(home, { recursive: true, force: true });
  });
  const call = async (name: string, args: Record<string, unknown>, error = false) => {
    const r = await consumer.callTool({ name, arguments: args });
    assert.equal(!!r.isError, error, name + ' ' + JSON.stringify(r.content));
    return r.structuredContent as Record<string, unknown>;
  };
  const { tools } = await consumer.listTools();
  assert.equal(tools.find((t) => t.name === 'bb_confirm_action')?.annotations?.destructiveHint, true);
  assert.deepEqual(tools.find((t) => t.name === 'bb_stage_document')?._meta?.['openai/fileParams'], ['file']);
  assert.ok(!tools.some((t) => /raw_request|submit_quiz|submit_assignment|start_quiz|save_quiz/.test(t.name)));
  const msg = { courseId, recipientId, text: 'Hola' };
  const first = await call('bb_prepare_message', msg);
  const confirm = (actionId: unknown, error = false) => call('bb_confirm_action', { actionId, confirm: true }, error);
  await call('bb_confirm_action', { actionId: first.actionId, confirm: false }, true);
  recipient = 'Otro';
  await confirm(first.actionId, true);
  const next = await call('bb_prepare_message', msg);
  await confirm(first.actionId, true);
  assert.equal(writes.length, 0);
  await confirm(next.actionId);
  await confirm(next.actionId, true);
  assert.equal(writes.length, 1);
  assert.equal((await call('bb_followups', {})).total, 1);
  await call('bb_track_conversation', { courseId, conversationId, state: 'resolved' });
  assert.equal((await call('bb_followups', {})).total, 0);
  for (const target of [{ conversationId }, { forumId }, { forumId, parentId: '_90_1' }]) {
    const view = await call('bb_prepare_message', { courseId, ...target, text: 'Responder' });
    await confirm(view.actionId);
  }
  await call('bb_mark_message_read', { courseId, conversationId, messageId: '_90_1' });
  failPost = true;
  const uncertain = await call('bb_prepare_message', { ...msg, text: 'Falla' });
  const before = writes.length;
  await confirm(uncertain.actionId, true);
  await confirm(uncertain.actionId, true);
  assert.equal(writes.length, before + 1);
  await call('bb_prepare_message', { ...msg, text: 'Falla' }, true);
  assert.equal(writes.length, before + 1);
  const stage = (ext: string) =>
    call('bb_stage_document', {
      file: { file_name: 'test.' + ext, file_id: 'file_id', download_url: 'https://files.oaiusercontent.com/' + ext },
    });
  await call(
    'bb_stage_document',
    { file: { file_name: 'test.pdf', file_id: 'id', download_url: 'http://localhost' } },
    true,
  );
  assert.match(JSON.stringify(await stage('docx')), /Reporte/);
  const file = await stage('pdf');
  const task = await call('bb_prepare_assignment', { courseId, contentId, documentId: file.documentId });
  await confirm(task.actionId, true);
  assert.equal(writes.filter((x) => x.startsWith('PATCH /gradebook')).length, 1);
  corrupt = false;
  store((db) => db.exec("DELETE FROM actions WHERE kind='assignment'"));
  const ok = await call('bb_prepare_assignment', { courseId, contentId, documentId: file.documentId });
  assert.equal((await confirm(ok.actionId)).receiptId, 'receipt');
  assert.equal(writes.filter((x) => x.startsWith('PATCH /gradebook')).length, 3);
  // Simulate a second independent tenant run with lost final acknowledgement.
  store((db) => db.exec("DELETE FROM actions WHERE kind='assignment'"));
  lost = true;
  posted = false;
  const retry = await call('bb_prepare_assignment', { courseId, contentId, documentId:file.documentId });
  assert.equal((await confirm(retry.actionId)).receiptId, 'recovered');
  await confirm(retry.actionId,true);
  assert.equal(writes.filter(x=>x.startsWith('PATCH /gradebook')).length,5);
  assert.throws(()=>prepare('one','message','expired',{},Date.now()-1));
  const expired=prepare('one','message','after-preview',{});
  store(db=>db.prepare("UPDATE actions SET expires=0 WHERE id=?").run(expired.actionId));
  assert.throws(()=>pending('one',expired.actionId));
  const p = prepare('one', 'message', 'user', { text: 'one' });
  assert.throws(() => pending('two', p.actionId));
  assert.throws(() => claim('one', p.actionId, 'tampered'));
  store((db) => db.exec('UPDATE actions SET expires=1'));
  assert.throws(() => pending('one', p.actionId));
});
