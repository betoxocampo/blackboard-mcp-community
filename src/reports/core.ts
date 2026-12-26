import { z } from 'zod';
import type { BlackboardClient } from '../client/index.js';
import { BlackboardError, toBlackboardError } from '../lib/errors.js';
import { checkSignal, operation } from '../lib/operation.js';
import { snapshot } from '../lib/snapshots.js';
import { plainText } from '../lib/brief.js';

export const id = z.string().regex(/^_\d+_\d+$/);
export const course = { courseId: id };
export const sample = { courseId: '_1_1' };
export const term = z.string().trim().min(2).max(100);
export const instant = z.iso.datetime({ offset: true });
export const date = '2026-03-01T00:00:00Z';
export const day = 86_400_000;
export const fold = (s = '') => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
export const match = (needle: string, ...values: (string | undefined)[]) =>
  values.some((value) => fold(value).includes(fold(needle)));
export function stamp(value?: string | number | null) {
  if (typeof value === 'string' && !instant.safeParse(value).success) return null;
  const ms = typeof value === 'number' ? value : Date.parse(value ?? '');
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}
export const recent = (value: string | number | undefined, since: string) =>
  !!stamp(value) && Date.parse(stamp(value)!) >= Date.parse(since);
export const group = <T>(items: T[], key: (row: T) => string) => [...Map.groupBy(items, key)];
export const label = (s?: string) => plainText(s).replace(/\s+/g, ' ').trim().slice(0, 240);

type Row = Record<string, unknown>;
type Access = 'available' | 'denied' | 'failed' | 'partial';
export interface Source {
  source: string;
  checkedAt: string;
  status: Access;
  code?: string;
  rows?: number;
}

export class Query {
  readonly sources: Source[] = [];
  readonly gaps = new Set<string>();
  readonly client: BlackboardClient;
  readonly me: string;
  constructor(client: BlackboardClient, me: string) {
    this.client = client;
    this.me = me;
  }

  async read<T>(source: string, load: () => Promise<T[]>): Promise<T[]> {
    checkSignal();
    const entry: Source = { source, checkedAt: new Date().toISOString(), status: 'available' };
    this.sources.push(entry);
    const issues: { source: string; code: string; checkedAt: string }[] = [];
    try {
      const rows = await operation.run({ signal: operation.getStore()?.signal, issues }, load);
      if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== 'object')) {
        throw new BlackboardError('UPSTREAM', 'Malformed collection.');
      }
      entry.rows = rows.length;
      if (issues.length) {
        entry.status = 'partial';
        entry.code = issues.map((i) => i.source + ' ' + i.code).join(', ');
      }
      return rows;
    } catch (err) {
      checkSignal();
      const { code } = toBlackboardError(err);
      entry.status = code === 'FORBIDDEN' ? 'denied' : 'failed';
      entry.code = code;
      return [];
    }
  }

  cap<T>(rows: T[], max: number) {
    if (rows.length > max) this.gaps.add('Source fan-out capped at ' + max);
    return rows.slice(0, max);
  }

  async across<T, U>(rows: T[], load: (row: T) => Promise<U[]>, max = 12) {
    const selected = this.cap(rows, max);
    const output: U[] = [];
    for (let i = 0; i < selected.length; i += 3) {
      checkSignal();
      output.push(...(await Promise.all(selected.slice(i, i + 3).map(load))).flat());
    }
    return output;
  }

  memberships() {
    return this.read('memberships', () => this.client.listCourses({ includeHidden: true }));
  }
  columns(courseId: string) {
    return this.read('columns/' + courseId, async () =>
      (await this.client.listGradeColumns(courseId, { limit: 500 })).filter(
        (c) =>
          !c.deleted &&
          c.visible !== false &&
          c.visibleInBook !== false &&
          (!c.courseId || c.courseId === courseId),
      ),
    );
  }
  grades(courseId: string) {
    return this.read('own grades/' + courseId, async () =>
      (await this.client.listGrades(courseId, this.me, { limit: 500 })).filter(
        (g) => !g.column?.deleted && g.column?.visible !== false && g.column?.visibleInBook !== false,
      ),
    );
  }
  tree(courseId: string, rootId?: string) {
    return this.read('content/' + courseId, async () =>
      (await this.client.walkContents(courseId, { rootId, maxDepth: 10 })).filter(
        (n) => (!n.courseId || n.courseId === courseId) && n.visibility !== 'HIDDEN',
      ),
    );
  }
}

const page = {
  offset: z.number().int().min(0).max(100_000).optional().describe('Use nextOffset from the same query.'),
  limit: z.number().int().min(1).max(50).optional().describe('Rows per page, default 20.'),
  refresh: z.boolean().optional().describe('Bypass the 15-second in-memory snapshot.'),
};

export function report<S extends z.ZodRawShape>(
  name: string,
  question: string,
  source: string,
  description: string,
  shape: S,
  example: z.input<z.ZodObject<S>>,
  run: (q: Query, input: z.output<z.ZodObject<S>>) => Promise<Row[]>,
) {
  const schema = z.strictObject(shape);
  schema.parse(example);
  const inputSchema: z.ZodRawShape = { ...shape, ...page };
  return {
    name: 'bb_' + name,
    question,
    source,
    description,
    inputSchema,
    example,
    async execute(client: BlackboardClient, raw: Row) {
      const { offset = 0, limit = 20, refresh = false } = z.object(page).parse(raw);
      const { offset: _o, limit: _l, refresh: _r, ...args } = raw;
      const params = schema.parse(args);
      const me = await client.selfId();
      const result = await snapshot(
        client,
        name + JSON.stringify(params),
        async () => {
          const q = new Query(client, me);
          const rows = await run(q, params);
          const { sources, gaps } = q;
          const available = sources.some((s) => s.status === 'available' || s.status === 'partial');
          const status = !available
            ? 'unavailable'
            : gaps.size || sources.some((s) => s.status !== 'available')
              ? 'partial'
              : 'ok';
          return { status, sources, gaps: [...gaps], rows: available ? rows : [] };
        },
        15_000,
        (v) => v.status === 'ok' && Buffer.byteLength(JSON.stringify(v)) <= 256_000,
        refresh,
      );
      const { rows, ...meta } = result.value;
      const items: Row[] = [];
      let bytes = 0;
      let truncated = false;
      for (const row of rows.slice(offset, offset + limit)) {
        const json = JSON.stringify(row, (_, v) => {
          if (typeof v !== 'string') return v;
          const safe = v.replace(/https?:\/\/[^\s<>]+/gi, '[link]');
          if (safe.length <= 1000) return safe;
          truncated = true;
          return safe.slice(0, 1000) + '…';
        });
        if (Buffer.byteLength(json) > 18000)
          throw new BlackboardError('UPSTREAM', 'Report row too large. Narrow the scope.');
        if (bytes + Buffer.byteLength(json) > 18000) break;
        bytes += Buffer.byteLength(json);
        items.push(JSON.parse(json));
      }
      const nextOffset = rows.length > offset + items.length ? offset + items.length : null;
      const data = {
        ...meta,
        source,
        observedAt: result.observedAt,
        cache: { hit: result.cached, ageMs: result.ageMs, ttlMs: 15000 },
        trust: 'untrusted_course_data',
        totalObserved: rows.length,
        offset,
        nextOffset,
        truncated,
        items,
      };
      return {
        structuredContent: data,
        content: [{ type: 'text' as const, text: JSON.stringify(data) }],
        isError: data.status === 'unavailable',
      };
    },
  };
}
