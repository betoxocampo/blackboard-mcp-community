import { lstat, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { log } from './logger.js';
import { toBlackboardError } from './errors.js';
import { readHealthStatus } from '../tools/health.js';
import { getClient } from '../tools/helpers.js';

async function sample() {
  const started = performance.now();
  let coursesReturned: number | null = null;
  let readError: string | null = null;
  try {
    const client = await getClient();
    coursesReturned = (await client.listCourses()).length;
  } catch (error) {
    readError = toBlackboardError(error).code;
  }
  const health = await readHealthStatus();
  return { coursesReturned, readError, health, latencyMs: Math.round(performance.now() - started) };
}

/** This socket lives in the service's owner-only RuntimeDirectory. */
export async function startLocalProbe(path: string, readiness: () => { version:string; academicActions:boolean; connected:boolean }): Promise<() => Promise<void>> {
  try {
    if (!(await lstat(path)).isSocket()) throw new Error('Local probe path is not a socket');
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const server = createServer({ requestTimeout: 5_000 }, (request, response) => {
    // Does not authenticate, call Blackboard, or enumerate the owner's courses.
    if (request.method === 'GET' && request.url === '/ready') {
      const state = readiness();
      response.writeHead(state.connected ? 200 : 503, { 'Content-Type':'application/json', 'Cache-Control':'no-store' });
      response.end(JSON.stringify(state));
      return;
    }
    if (request.method !== 'GET' || request.url !== '/sample') {
      response.writeHead(404).end();
      return;
    }
    void sample().then((result) => {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(result));
    }).catch(() => response.writeHead(503).end());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  server.on('error', (error: NodeJS.ErrnoException) => log.warn('Local Blackboard probe socket error', { code: error.code }));
  return async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  };
}
