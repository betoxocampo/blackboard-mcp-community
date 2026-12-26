// Run from either worktree after building. No files, credentials or network needed.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { platform, arch, cpus } from 'node:os';
const load = (name) => import(pathToFileURL(resolve('dist', name + '.js')));
const { BlackboardClient } = await load('client/index');
const { HttpClient } = await load('client/http');
const { expand } = await load('client/endpoints');
const { buildDailySummary, cachedDailySummary = buildDailySummary } = await load('tools/daily');
const count = Number(process.argv[2] ?? 20);
const baseUrl = 'https://campus.example.invalid';
const config = { baseUrl, pageSize: 50, extraHosts: [], allowWrites: false };
const courses = Array.from({ length: 11 }, (_, i) => ({
  courseId: '_' + (i + 1) + '_1',
  course: { id: '_' + (i + 1) + '_1', name: 'Course ' + i },
}));
const now = new Date(),
  date = now.toISOString();
const user = { id: '_99_1' };
function page(req) {
  const url = new URL(req.relativeUrl, baseUrl);
  const courseId = url.pathname.split('/')[3];
  const row = { id: '_21_1', title: 'Lab', courseId };
  if (url.pathname.endsWith('/grades'))
    Object.assign(row, {
      columnId: '_22_1',
      effectiveScore: 9,
      column: { id: '_22_1', possible: 10, gradesReleased: true },
      lastOverrideDate: date,
    });
  else if (url.pathname.endsWith('/columns'))
    Object.assign(row, { id: '_22_1', columnName: 'Lab', dueDate: date });
  else Object.assign(row, { createdDate: date, modifiedDate: date, unreadCount: 1 });
  if (!courses.some((c) => c.courseId === courseId)) throw Error('Fixture route');
  return { status: 200, body: { results: [row] } };
}
function makeClient() {
  const session = {
    baseUrl,
    user,
    jar: {},
    userAgent: 'fixture',
    cookieHeader: async () => '',
    adoptIfNewer: async () => false,
    persist: async () => {},
  };
  return new BlackboardClient(new HttpClient(session, config), config);
}
console.log(
  JSON.stringify({
    node: process.version,
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0].model,
    count,
    courses: 11,
  }),
);
for (const ms of [40, 220]) {
  let requests = 0;
  globalThis.fetch = async (url, opts) => {
    requests++;
    await delay(ms);
    const path = new URL(url).pathname;
    if (path === expand('self')) return Response.json(user);
    if (path === expand('selfMemberships')) return Response.json({ results: courses });
    if (path === expand('stream')) return Response.json({ sv_streamEntries: [] });
    if (path === expand('todoItems'))
      return Response.json({
        futureDueItems: [{ title: 'Lab', column: { id: '_22_1', courseId: '_1_1' }, dueDate: date }],
      });
    if (path === expand('batch')) return Response.json(JSON.parse(opts.body).map(page));
    throw Error('Unknown fixture route');
  };
  const rows = { cold: [], warm: [] };
  for (let i = 0; i < count; i++) {
    const client = makeClient();
    for (const mode of Object.keys(rows)) {
      requests = 0;
      const start = performance.now();
      const out = await cachedDailySummary(client, {});
      const error =
        out.status !== 'ok' || out.courseCount !== 11 || out.sections.announcements.items.length !== 11;
      if (error && i === 0) console.error(out.status, out.issues);
      rows[mode].push({
        elapsed: performance.now() - start,
        requests,
        error,
        rss: process.memoryUsage().rss / 1048576,
      });
    }
  }
  for (const [mode, data] of Object.entries(rows)) {
    const sorted = data.map((d) => d.elapsed).sort((a, b) => a - b);
    const p = (n) => +sorted[Math.ceil(count * n) - 1].toFixed(2);
    const errors = data.filter((d) => d.error).length;
    if (errors) process.exitCode = 1;
    console.log(
      JSON.stringify({
        ms,
        mode,
        p50: p(0.5),
        p95: p(0.95),
        requests: data.reduce((a, d) => a + d.requests, 0) / count,
        peakSampleMiB: +Math.max(...data.map((d) => d.rss)).toFixed(1),
        errors,
      }),
    );
  }
}
