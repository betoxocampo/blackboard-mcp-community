import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Session, BlackboardClient, ConfigSchema, HttpClient, BlackboardError } from '../dist/index.js';
import { readHealthStatus } from '../dist/tools/health.js';

const state = mkdtempSync(join(tmpdir(), 'bb-health-'));
process.env.BLACKBOARD_MCP_HOME = state;
after(() => rmSync(state, { recursive: true, force: true }));

async function createClient() {
  const baseUrl = 'https://example.invalid';
  const config = ConfigSchema.parse({ baseUrl });
  const session = await Session.fromCookieHeader(baseUrl, 'JSESSIONID=SYNTHETIC_PRIVATE');
  session.user = { id: '_1_1', displayName: 'PRIVATE USER', userName: 'PRIVATE USERNAME' };
  return new BlackboardClient(new HttpClient(session, config), config);
}

test('health proves the account with a fresh GET and reports TTL without identity or cookies', async (t) => {
  const client = await createClient();
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    assert.equal(init.method, 'GET');
    paths.push(input.pathname);
    return input.pathname.endsWith('/users/me')
      ? Response.json({ id: '_1_1', userName: 'PRIVATE USERNAME' })
      : Response.json({ timeBeforeTimeout: 90_000 });
  });
  const result = await readHealthStatus(async () => client);
  assert.equal(result.status, 'ok');
  assert.equal(result.authentication, 'valid');
  assert.equal(result.ttlSeconds, 90);
  assert.equal(result.lastVerifiedRenewalAt, null);
  assert.ok(result.lastSuccessfulQueryAt);
  assert.deepEqual(paths, ['/learn/api/v1/users/me', '/learn/api/v1/utilities/timeUntilBbSessionInactive']);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|SYNTHETIC|_1_1/);
});

test('health reports an expired cookie without walking SSO or exposing response details', async (t) => {
  const client = await createClient();
  const request = t.mock.method(globalThis, 'fetch', async () => new Response('PRIVATE RESPONSE', { status: 401 }));
  const result = await readHealthStatus(async () => client);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(result.availability, 'reachable');
  assert.equal(result.authentication, 'reauth_required');
  assert.equal(result.ttlSeconds, null);
  assert.equal(result.manualLoginRequired, null);
  assert.equal(result.recentErrors.at(-1)?.code, 'SESSION_EXPIRED');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('health reports expiry confirmed by the TTL after a successful identity read', async (t) => {
  const client = await createClient();
  const request = t.mock.method(globalThis, 'fetch', async (input: URL) => input.pathname.endsWith('/users/me')
    ? Response.json({ id: '_1_1' })
    : Response.json({ timeBeforeTimeout: 0 }));
  const result = await readHealthStatus(async () => client);
  assert.equal(request.mock.callCount(), 2);
  assert.equal(result.authentication, 'reauth_required');
  assert.equal(result.ttlSeconds, 0);
  assert.equal(result.manualLoginRequired, null);
  assert.deepEqual(result.probeErrors, ['SESSION_EXPIRED']);
});

test('health preserves expiry reported by Blackboard during the TTL read', async (t) => {
  const client = await createClient();
  const request = t.mock.method(globalThis, 'fetch', async (input: URL) => input.pathname.endsWith('/users/me')
    ? Response.json({ id: '_1_1' })
    : new Response('PRIVATE RESPONSE', { status: 401 }));
  const result = await readHealthStatus(async () => client);
  assert.equal(request.mock.callCount(), 2);
  assert.equal(result.status, 'reauth_required');
  assert.equal(result.availability, 'reachable');
  assert.equal(result.manualLoginRequired, null);
  assert.deepEqual(result.probeErrors, ['SESSION_EXPIRED']);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('health separates network failure and missing session', async () => {
  const offline = await readHealthStatus(async () => {
    throw new BlackboardError('NETWORK', 'PRIVATE DIAGNOSTIC');
  });
  assert.equal(offline.status, 'offline');
  assert.equal(offline.authentication, 'unknown');
  assert.equal(offline.manualLoginRequired, false);
  const noSession = await readHealthStatus(async () => {
    throw new BlackboardError('NOT_AUTHENTICATED', 'PRIVATE DIAGNOSTIC');
  });
  assert.equal(noSession.availability, 'unknown');
  assert.equal(noSession.manualLoginRequired, true);
  assert.doesNotMatch(JSON.stringify([offline, noSession]), /PRIVATE/);
});

test('health stops at the identity probe if Blackboard reports a different account', async (t) => {
  const client = await createClient();
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ id: '_other_1', userName: 'PRIVATE OTHER' }));
  const result = await readHealthStatus(async () => client);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(result.status, 'reauth_required');
  assert.equal(result.authentication, 'reauth_required');
  assert.equal(result.manualLoginRequired, true);
  assert.deepEqual(result.probeErrors, ['ACCOUNT_MISMATCH']);
  assert.equal(client.http.session.user?.id, '_1_1');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|_other_1/);
});

test('health recovers on the same client after a network interruption without attempting sign-in', async (t) => {
  const client = await createClient();
  let offline = true;
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    paths.push(input.pathname);
    if (offline) throw new TypeError('fetch failed', {
      cause: Object.assign(new Error('PRIVATE OFFLINE DIAGNOSTIC'), { code: 'ECONNRESET' }),
    });
    return input.pathname.endsWith('/users/me')
      ? Response.json({ id: '_1_1' })
      : Response.json({ timeBeforeTimeout: 45_000 });
  });

  const disconnect = await readHealthStatus(async () => client);
  assert.equal(disconnect.status, 'offline');
  assert.equal(disconnect.lastSuccessfulQueryAt, null);
  assert.deepEqual(disconnect.probeErrors, ['NETWORK']);
  assert.doesNotMatch(JSON.stringify(disconnect), /PRIVATE/);

  offline = false;
  const reconnect = await readHealthStatus(async () => client);
  assert.equal(reconnect.status, 'ok');
  assert.equal(reconnect.authentication, 'valid');
  assert.equal(reconnect.ttlSeconds, 45);
  assert.ok(reconnect.lastSuccessfulQueryAt);
  assert.equal(reconnect.lastVerifiedRenewalAt, null);
  assert.deepEqual(paths, ['/learn/api/v1/users/me', '/learn/api/v1/users/me', '/learn/api/v1/utilities/timeUntilBbSessionInactive']);
});

test('a disconnect while reading the response body is a network failure', async (t) => {
  const client = await createClient();
  const disconnected = new TypeError('terminated', {
    cause: Object.assign(new Error('PRIVATE SOCKET DIAGNOSTIC'), { code: 'UND_ERR_SOCKET' }),
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.error(disconnected); },
  })));

  const result = await readHealthStatus(async () => client);
  assert.equal(result.status, 'offline');
  assert.equal(result.authentication, 'unknown');
  assert.deepEqual(result.probeErrors, ['NETWORK']);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});
