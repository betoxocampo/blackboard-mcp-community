import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Session, HttpClient, ConfigSchema, downloadToDisk } from '../dist/index.js';
import { safeFileName } from '../dist/lib/files.js';
import { extractEmbeddedFiles } from '../dist/lib/extract.js';

async function buildClient() {
  const baseUrl = 'https://example.invalid';
  return new HttpClient(await Session.fromCookieHeader(baseUrl, 'JSESSIONID=fixture'), ConfigSchema.parse({ baseUrl }));
}

test('download rejects an oversized stream before requesting the rest of its body', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-download-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let canceled = false;
  let pulled = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        assert.ok(pulled < 6);
        controller.enqueue(new Uint8Array(8));
      },
      cancel() { canceled = true; },
    });
    return new Response(stream);
  });
  await assert.rejects(downloadToDisk(await buildClient(), '/file', { dir, fileName: 'file', maxBytes: 10 }), /exceeds/);
  assert.equal(canceled, true);
  assert.deepEqual(readdirSync(dir), []);
});

test('an updated same-size file is not served from the existing copy', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-download-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let body = 'first!';
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  const client = await buildClient();
  const opts = { dir, fileName: 'course.txt', maxBytes: 100 };
  const first = await downloadToDisk(client, '/file', opts);
  body = 'second';
  const changed = await downloadToDisk(client, '/file', opts);
  assert.equal(changed.cached, false);
  assert.notEqual(changed.path, first.path);
  assert.equal(readFileSync(changed.path, 'utf8'), 'second');

  const revisited = await downloadToDisk(client, '/file', opts);
  assert.equal(revisited.cached, true);
  assert.equal(revisited.path, changed.path);
  assert.equal(readdirSync(dir).length, 2);
});

test('concurrent downloads keep one private copy of the same file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-download-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => new Response('fixture data'));
  const client = await buildClient();
  const opts = { dir, fileName: 'course.txt', maxBytes: 100 };
  const [first, second] = await Promise.all([
    downloadToDisk(client, '/file', opts),
    downloadToDisk(client, '/file', opts),
  ]);
  assert.equal(first.path, second.path);
  assert.notEqual(first.cached, second.cached);
  assert.deepEqual(readdirSync(dir), ['course.txt']);
  if (process.platform !== 'win32') assert.equal(statSync(first.path).mode & 0o777, 0o600);
});

test('download leaves symlink targets untouched and rejects a symlinked course folder', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-download-'));
  const outside = mkdtempSync(join(tmpdir(), 'bb-download-outside-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'existing.txt'), 'fixture data', { mode: 0o600 });
  symlinkSync(join(outside, 'existing.txt'), join(dir, 'existing.txt'));
  symlinkSync(join(outside, 'dangling.txt'), join(dir, 'dangling.txt'));
  symlinkSync(outside, join(dir, 'course'));
  const requests = t.mock.method(globalThis, 'fetch', async () => new Response('fixture data'));
  const client = await buildClient();
  for (const fileName of ['existing.txt', 'dangling.txt']) {
    const result = await downloadToDisk(client, '/file', { dir, fileName, maxBytes: 100 });
    assert.notEqual(result.path, join(dir, fileName));
    assert.equal(result.cached, false);
    assert.equal(readFileSync(result.path, 'utf8'), 'fixture data');
  }
  await assert.rejects(downloadToDisk(client, '/file', { dir: join(dir, 'course'), maxBytes: 100 }), /local directory/);
  assert.equal(requests.mock.callCount(), 2);
  assert.equal(existsSync(join(outside, 'dangling.txt')), false);
  assert.equal(readFileSync(join(outside, 'existing.txt'), 'utf8'), 'fixture data');
});

test('untrusted Unicode filenames are capped in bytes and the fallback is sanitized', () => {
  const name = safeFileName(`${'📚'.repeat(150)}.pptx`);
  assert.ok(Buffer.byteLength(name) <= 200);
  assert.ok(!name.includes('\ufffd'));
  assert.match(name, /\.pptx$/);
  assert.equal(safeFileName(undefined, '../folder/name'), '_folder_name');
});

test('embedded file discovery stays on the Blackboard file route', () => {
  const body = [
    '<a href="//another.example/bbcswebdav/file">External</a>',
    '<a href="/unrelated?preview=/bbcswebdav/file">Other route</a>',
    '<a href="/bbcswebdav/%2e%2e/non-file">Normalizes away from the file route</a>',
    '<a href="/bbcswebdav/file%20name?one=1&amp;two=2">File</a>',
  ].join('');
  assert.deepEqual(extractEmbeddedFiles(body), [{ url: '/bbcswebdav/file%20name?one=1&two=2' }]);
});

test('Academic follows approved HTTPS file redirects without forwarding upstream credentials', async (t) => {
  const previous = process.env.BLACKBOARD_MCP_PROFILE;
  process.env.BLACKBOARD_MCP_PROFILE = 'academic';
  t.after(() => {
    if (previous === undefined) delete process.env.BLACKBOARD_MCP_PROFILE;
    else process.env.BLACKBOARD_MCP_PROFILE = previous;
  });
  const client = await buildClient();
  client.config.extraHosts.push('files.example.invalid');
  const response = t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    const headers = new Headers(options.headers);
    if (url.host === 'example.invalid') {
      assert.ok(headers.has('authorization'));
      return Response.redirect('https://files.example.invalid/download');
    }
    assert.equal(url.host, 'files.example.invalid');
    assert.equal(headers.has('authorization'), false);
    assert.equal(headers.has('cookie'), false);
    assert.equal(headers.has('x-blackboard-xsrf'), false);
    return new Response('file');
  });
  assert.equal(await client.text({ path: '/file', headers: { Authorization: 'fixture', 'X-Blackboard-XSRF': 'fixture' } }), 'file');
  await assert.rejects(client.text({ path: 'http://example.invalid/file' }), /HTTPS/);
  await assert.rejects(client.text({ path: 'https://unapproved.cloudfront.net/file' }), /Refusing/);
  assert.equal(response.mock.callCount(), 2);
});
