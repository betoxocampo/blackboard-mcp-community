import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Session } from '../dist/auth/session.js';
import { BlackboardClient, HttpClient } from '../dist/client/index.js';
import { operation } from '../dist/lib/operation.js';
import { snapshot } from '../dist/lib/snapshots.js';
import { limitedBytes } from '../dist/tools/documents.js';

const baseUrl = 'https://campus.example.invalid';
async function client(id = '_1_1') {
  const session = await Session.fromCookieHeader(baseUrl, 'JSESSIONID=synthetic');
  session.user = { id };
  const config = {
    baseUrl,
    extraHosts: ['media.example.invalid'],
    allowWrites: true,
    pageSize: 100,
    maxDownloadBytes: 1024,
  };
  return new BlackboardClient(new HttpClient(session, config), config);
}

test('concurrency is bounded across a burst and provider throttling applies to other reads', async (t) => {
  const c = await client();
  let active = 0,
    peak = 0,
    calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    peak = Math.max(peak, ++active);
    await delay(15);
    active--;
    return calls <= 9
      ? Response.json({})
      : new Response('', { status: 429, headers: { 'Retry-After': '60' } });
  });
  await Promise.all(Array.from({ length: 9 }, () => c.http.json({ path: '/ok' })));
  assert.equal(peak, 4);
  await assert.rejects(c.http.json({ path: '/limited' }), { code: 'RATE_LIMITED' });
  await assert.rejects(c.http.json({ path: '/another' }), { code: 'RATE_LIMITED' });
  assert.equal(calls, 10);
});

test('Retry-After supports HTTP dates on 503, including long waits', async (t) => {
  const c = await client();
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response('', {
        status: 503,
        headers: { 'Retry-After': new Date(Date.now() + 60_000).toUTCString() },
      }),
  );
  await assert.rejects(c.http.json({ path: '/offline' }), { status: 503 });
  await assert.rejects(c.http.json({ path: '/other' }), { code: 'RATE_LIMITED' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('transient errors recover, forbidden and mutations never replay, timeouts abort', async (t) => {
  const c = await client();
  let hits = 0;
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    switch (++hits) {
      case 1:
        throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
      case 2:
        return Response.json({ recovered: true });
      case 3:
        return new Response('authenticated but no permission', { status: 403 });
      case 4:
        return new Response('', { status: 502 });
      case 5:
        return new Response('', { status: 503 });
      case 6:
        return Response.json({ recovered: true });
      default:
        await delay(100, undefined, { signal: init.signal! });
        return Response.json({});
    }
  });
  assert.deepEqual(await c.http.json({ path: '/read' }), { recovered: true });
  await assert.rejects(c.http.json({ path: '/read' }), { code: 'FORBIDDEN' });
  await assert.rejects(c.http.json({ path: '/write', method: 'POST' }), { status: 502 });
  assert.equal(hits, 4);
  assert.deepEqual(await c.http.json({ path: '/read' }), { recovered: true });
  await assert.rejects(c.http.json({ path: '/slow', timeoutMs: 5, retries: 0 }), { code: 'NETWORK' });
  assert.equal(hits, 7);
});

test('redirects carry neither private query nor credentials to an allowed file host', async (t) => {
  const c = await client();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    if (++calls === 1)
      return new Response(null, {
        status: 302,
        headers: { location: 'https://media.example.invalid/document' },
      });
    assert.equal(url.search, '');
    assert.equal(new Headers(init.headers).has('cookie'), false);
    assert.equal(new Headers(init.headers).has('authorization'), false);
    return Response.json({});
  });
  await c.http.json({ path: '/file', query: { key: 'synthetic' }, headers: { Authorization: 'synthetic' } });
  assert.equal(calls, 2);
  await assert.rejects(c.http.request({ path: '/anything', method: 'PATCH', forceAllowWrite: true }), {
    code: 'FORBIDDEN',
  });
});

test('parallel reads deduplicate, cancellation is per subscriber, rotation and mutations invalidate', async () => {
  const c = await client(),
    other = await client('_2_1');
  let calls = 0;
  const load = async () => {
    const count = ++calls;
    await delay(20);
    return { count };
  };
  const get = (target = c, refresh = false) => snapshot(target, 'course/1', load, 15000, () => true, refresh);
  const controller = new AbortController();
  const first = operation.run({ signal: controller.signal, issues: [] }, () => get());
  const second = get();
  await delay(3);
  controller.abort();
  await assert.rejects(first, { code: 'CANCELLED' });
  assert.equal((await second).value.count, 1);
  const cached = await get();
  assert.equal(cached.cached, true);
  cached.value.count = 99;
  assert.equal((await get()).value.count, 1);
  assert.equal((await get(other)).value.count, 2);
  c.http.invalidate();
  assert.equal((await get()).value.count, 3);
  assert.equal((await get(c, true)).value.count, 4);
  c.http.session.user = { id: '_3_1' };
  assert.equal((await get()).value.count, 5);
  c.http.session.jar = other.http.session.jar;
  assert.equal((await get()).value.count, 6);
  await snapshot(c, 'course/1', load, 0, () => false);
  assert.equal((await get()).value.count, 8);
});

test('malformed collections, unsafe cursors, wrong grade owner and interrupted paging are not successful empties', async (t) => {
  const c = await client();
  const pages = [
    {},
    { results: [{}], paging: { nextPage: 'https://media.example.invalid/x?offset=1' } },
    { results: [{}], paging: { nextPage: '/x?userId=other&offset=1' } },
    { results: [{ userId: 'other' }] },
    { results: [{}], paging: { nextPage: '/x?cursor=a' } },
    { results: [{}], paging: { nextPage: '/x?cursor=a' } },
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json(pages.shift()));
  await assert.rejects(c.paginate('/x'), { code: 'UPSTREAM' });
  await assert.rejects(c.paginate('/x'), { code: 'UPSTREAM' });
  await assert.rejects(c.paginate('/x', { query: { userId: 'me' } }), { code: 'UPSTREAM' });
  await assert.rejects(c.listGrades('_1_1', '_1_1'), { code: 'FORBIDDEN' });
  await assert.rejects(c.paginate('/x'), { code: 'UPSTREAM' });
  assert.equal(pages.length, 0);
});

test('large attachments are streamed and capped even without Content-Length', async () => {
  const size = 24 * 1024 * 1024;
  function stream(n: number) {
    return new Response(
      new ReadableStream({
        pull(ctrl) {
          if (!n) {
            ctrl.close();
            return;
          }
          const bytes = Math.min(n, 65536);
          ctrl.enqueue(new Uint8Array(bytes));
          n -= bytes;
        },
      }),
    );
  }
  assert.equal((await limitedBytes(stream(size))).length, size);
  await assert.rejects(limitedBytes(stream(size + 1)), { code: 'FORBIDDEN' });
});

test('deadline reads preserve successful subwindows when one permission is denied', async (t) => {
  const c = await client();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    ++requests === 1
      ? new Response('denied', { status: 403 })
      : Response.json({ futureDueItems: [{ title: 'Lab', dueDate: '2026-03-20T00:00:00Z' }] }),
  );
  const errors: string[] = [];
  const rows = await c.listTodo({
    since: '2026-03-01T00:00:00Z',
    until: '2026-03-30T00:00:00Z',
    onGap: (e) => errors.push(e),
  });
  assert.equal(rows[0]?.title, 'Lab');
  assert.deepEqual(errors, ['FORBIDDEN']);
});

test('membership continuation reaches historic courses and filters hidden rows only on request', async (t) => {
  const c = await client();
  t.mock.method(globalThis, 'fetch', async (url: URL) =>
    url.searchParams.get('offset') === '1'
      ? Response.json({ results: [{ courseId: '_2_1', userHasHidden: true }], paging: { nextPage: '' } })
      : Response.json({
          results: [{ courseId: '_1_1' }],
          paging: { count: 2, nextPage: url.pathname + '?offset=1' },
        }),
  );
  assert.equal((await c.listCourses({ includeHidden: true })).length, 2);
  assert.equal((await c.listCourses()).length, 1);
});

test('partial reads keep the timestamp and error code without echoing private diagnostics', async () => {
  const { guard, text } = await import('../dist/tools/helpers.js');
  const { note } = await import('../dist/lib/operation.js');
  const network = Object.assign(new Error('private-hostname'), { code: 'ENOTFOUND' });
  const partial = guard('partial', async () => {
    note('schema', network);
    note('schema', network);
    return text('visible');
  });
  const result = await partial({});
  assert.equal(result.structuredContent?.status, 'partial');
  const issues = result.structuredContent?.issues as { checkedAt: string; code: string }[];
  assert.equal(issues.length, 1);
  assert.equal(issues[0]?.code, 'NETWORK');
  assert.ok(Date.parse(issues[0]!.checkedAt));
  const failed = await guard('network', async () => {
    throw network;
  })({});
  assert.equal(failed.isError, true);
  assert.doesNotMatch(JSON.stringify([result, failed]), /private-hostname/);
});

test('a denied read or expiry evicts a warm result immediately', async (t) => {
  const c = await client();
  let count = 0;
  const get = () =>
    snapshot(
      c,
      'report',
      async () => ++count,
      15000,
      () => true,
    );
  assert.equal((await get()).value, 1);
  assert.equal((await get()).cached, true);
  let status = 403;
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status }));
  for (const [code, value] of [
    [403, 2],
    [401, 3],
  ] as const) {
    status = code;
    await assert.rejects(c.http.json({ path: '/course', allowRefresh: false, retries: 0 }));
    assert.equal((await get()).value, value);
    assert.equal((await get()).cached, true);
  }
});

test('a new account cannot receive the previous account’s in-flight result', async () => {
  const c = await client();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const inFlight = snapshot(
    c,
    'report',
    async () => {
      started.resolve();
      await release.promise;
      return 'previous';
    },
    15000,
    () => true,
  );
  await started.promise;
  c.http.session.user = { id: '_2_1' };
  release.resolve();
  await assert.rejects(inFlight, { code: 'NOT_AUTHENTICATED' });
});

test('an identity mismatch invalidates the prior identity and the snapshot', async (t) => {
  const c = await client();
  t.mock.method(c.http.session, 'persist', async () => {});
  let owner = '_1_1';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: owner }));
  assert.equal(await c.selfId(), owner);
  let n = 0;
  const get = () =>
    snapshot(
      c,
      'grades',
      async () => ++n,
      15000,
      () => true,
    );
  assert.equal((await get()).value, 1);
  owner = '_2_1';
  const { readHealthStatus } = await import('../dist/tools/health.js');
  const check = await readHealthStatus(async () => c);
  assert.ok(check.probeErrors.includes('ACCOUNT_MISMATCH'));
  await assert.rejects(c.selfId(), { code: 'NOT_AUTHENTICATED' });
  assert.equal((await get()).cached, false);
});

test('interrupted retry waits preserve the request cancellation code', async (t) => {
  const c = await client();
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    setTimeout(() => controller.abort(), 25);
    return new Response('busy', { status: 503 });
  });
  await assert.rejects(
    operation.run({ signal: controller.signal, issues: [] }, () =>
      c.http.json({ path: '/course', retries: 1 }),
    ),
    { code: 'CANCELLED' },
  );
  assert.equal(fetch.mock.callCount(), 1);
});

test('rejected HTTP requests release streams and a 403 reads only a bounded prefix', async (t) => {
  const cancelled: number[] = [];
  let status = 302;
  let pulls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const code = status;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(8192));
        if (pulls > 12) controller.close();
      },
      cancel() {
        cancelled.push(code);
      },
    });
    return new Response(body, {
      status: code,
      headers: { location: '/webapps/login/' },
    });
  });
  for (const [responseCode, code] of [
    [302, 'SESSION_EXPIRED'],
    [401, 'SESSION_EXPIRED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [429, 'RATE_LIMITED'],
    [503, 'UPSTREAM'],
  ] as const) {
    const c = await client();
    pulls = 0;
    status = responseCode;
    await assert.rejects(c.http.json({ path: '/course', allowRefresh: false, retries: 0 }), { code });
    assert.equal(cancelled.at(-1), responseCode);
    assert.ok(pulls <= 5);
  }
});

test('explicit 404 access keeps the body, and a split 403 login marker still means expired', async (t) => {
  const c = await client();
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('not here', { status: 404 }));
  assert.equal(await c.http.text({ path: '/optional', allowNotFound: true }), 'not here');
  fetch.mock.mockImplementation(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from('session has ex'));
            controller.enqueue(Buffer.from('pired'));
            controller.close();
          },
        }),
        { status: 403 },
      ),
  );
  await assert.rejects(c.http.json({ path: '/course', allowRefresh: false }), { code: 'SESSION_EXPIRED' });
});

test('a positive sub-second lifetime stays positive and zero invalidates cached identity', async (t) => {
  const c = await client();
  let ttl = 15;
  let checks = 0;
  t.mock.method(c.http.session, 'persist', async () => {});
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.pathname.endsWith('/users/me')) {
      checks++;
      return Response.json({ id: c.http.session.user?.id });
    }
    return Response.json({ timeBeforeTimeout: ttl });
  });
  assert.equal(await c.selfId(), '_1_1');
  assert.equal(await c.sessionSecondsRemaining(), 1);
  assert.equal(await c.selfId(), '_1_1');
  assert.equal(checks, 1);
  ttl = 0;
  assert.equal(await c.sessionSecondsRemaining(), 0);
  assert.equal(await c.selfId(), '_1_1');
  assert.equal(checks, 2);
  c.http.session.user = { id: '_2_1' };
  assert.equal(await c.selfId(), '_2_1');
  assert.equal(checks, 3);
});

test('rotation between cache lookup and delivery reloads a warm entry once', async (t) => {
  const c = await client();
  let count = 0;
  const read = () =>
    snapshot(
      c,
      'marks',
      async () => ++count,
      15000,
      () => true,
    );
  await read();
  let adoptions = 0;
  t.mock.method(c.http, 'adoptStoredSession', async () => {
    if (++adoptions === 2) c.http.invalidate();
    return false;
  });
  const result = await read();
  assert.equal(result.cached, false);
  assert.equal(result.value, 2);
  assert.equal((await read()).cached, true);
  assert.equal(count, 2);
});
