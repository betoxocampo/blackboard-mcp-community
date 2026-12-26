import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ensureDir, stateDir } from './paths.js';
import { BlackboardError } from './errors.js';

export const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const ownerKey = (origin: string, id: string) => digest(JSON.stringify([origin, id]));

export function requireCondition(value: unknown, message: string): asserts value {
  if (!value) throw new BlackboardError('FORBIDDEN', message);
}

// Separate the short-lived document/draft cache from the minimal action history.
export function store<T>(fn: (db: DatabaseSync) => T): T {
  // Reuse a compatible history during upgrades. Never take paths from tool arguments.
  const file = process.env.BLACKBOARD_MCP_HISTORY_FILE ?? 'academic.sqlite';
  requireCondition(/^[a-zA-Z0-9_-]{1,48}\.sqlite$/.test(file) && file.toLowerCase() !== 'renewal.sqlite',
    'Invalid local history filename.');
  const db = new DatabaseSync(join(ensureDir(stateDir()), file));
  try {
    db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS documents (
        owner TEXT, id TEXT PRIMARY KEY, metadata TEXT, bytes BLOB, expires INTEGER);
      CREATE TABLE IF NOT EXISTS actions (
        owner TEXT, id TEXT PRIMARY KEY, fingerprint TEXT, payload TEXT,
        kind TEXT, target TEXT, expires INTEGER, state TEXT, result TEXT, created INTEGER);
      CREATE TABLE IF NOT EXISTS tracking (
        owner TEXT, courseId TEXT, conversationId TEXT, state TEXT, due TEXT, updated TEXT,
        PRIMARY KEY(owner,courseId,conversationId));
    `);
    const now = Date.now();
    db.prepare('DELETE FROM documents WHERE expires <= ?').run(now);
    db.prepare("UPDATE actions SET state='expired', payload=NULL WHERE state='pending' AND expires <= ?").run(now);
    db.prepare("DELETE FROM actions WHERE created < ? AND state NOT IN ('uncertain','sending')").run(now - 90 * 86400000);
    return fn(db);
  } finally {
    db.close();
  }
}

export function prepare(owner: string, kind: string, target: string, preview: object, deadline = Infinity) {
  const payload = JSON.stringify(preview);
  const id = randomUUID();
  const created = Date.now();
  const expires = Math.min(created + 15 * 60000, deadline);
  const fingerprint = digest(payload);
  store((db) => {
    db.exec('BEGIN IMMEDIATE');
    requireCondition(expires > Date.now(), 'La vista previa venció.');
    const prior = db
      .prepare(
        `SELECT state FROM actions WHERE owner=? AND
      ((target=? AND (state IN ('sending','uncertain') OR (kind='assignment' AND state='confirmed'))) OR
       (fingerprint=? AND state='confirmed' AND created>?))`,
      )
      .get(owner, target, fingerprint, created - 3600000);
    requireCondition(!prior, 'Acción duplicada o sin verificar. Revisa el historial en Blackboard.');
    db.prepare("UPDATE actions SET state='replaced', payload=NULL WHERE owner=? AND target=? AND state='pending'").run(
      owner,
      target,
    );
    db.prepare("INSERT INTO actions VALUES (?,?,?,?,?,?,?,'pending',NULL,?)").run(
      owner,
      id,
      fingerprint,
      payload,
      kind,
      target,
      expires,
      created,
    );
    db.exec('COMMIT');
  });
  return {
    preview,
    actionId: id,
    expiresAt: new Date(expires).toISOString(),
    instruction: 'Muestra el destino y contenido exactos. Pide autorización en un turno nuevo. No se ha enviado nada.',
  };
}

export function pending(owner: string, id: string) {
  const row = store((db) =>
    db.prepare("SELECT payload FROM actions WHERE owner=? AND id=? AND state='pending'").get(owner, id),
  );
  requireCondition(typeof row?.payload === 'string', 'Vista previa vencida, sustituida o ya utilizada.');
  return row.payload;
}

// Acquire before the first POST. Even a process crash must not permit an automatic replay.
export function claim(owner: string, id: string, payload: string) {
  const result = store((db) =>
    db
      .prepare(
        `UPDATE actions SET state='sending', payload=NULL
    WHERE owner=? AND id=? AND fingerprint=? AND state='pending' AND expires>?`,
      )
      .run(owner, id, digest(payload), Date.now()),
  );
  requireCondition(result.changes === 1, 'La acción cambió o venció. Prepara una vista nueva.');
}

export function checkpoint(owner: string, id: string, evidence: object) {
  const result = store(db => db.prepare(
    "UPDATE actions SET result=? WHERE owner=? AND id=? AND state='sending' AND expires>?"
  ).run(JSON.stringify(evidence), owner, id, Date.now()));
  requireCondition(result.changes === 1, 'La operación ya no está vigente. Verifica el borrador.');
}

export function finish(owner: string, id: string, result?: object) {
  store((db) =>
    db
      .prepare("UPDATE actions SET state=?, result=COALESCE(?,result) WHERE owner=? AND id=? AND state='sending'")
      .run(result ? 'confirmed' : 'uncertain', result ? JSON.stringify(result) : null, owner, id),
  );
}

export function track(owner: string, course: string, thread: string, state: string, due?: string) {
  store((db) =>
    db
      .prepare('INSERT OR REPLACE INTO tracking VALUES (?,?,?,?,?,?)')
      .run(owner, course, thread, state, due ?? null, new Date().toISOString()),
  );
}

export function followups(owner: string, all = false) {
  return store((db) =>
    db
      .prepare(
        `SELECT courseId,conversationId,state,due,updated FROM tracking WHERE owner=?
    AND (? OR state NOT IN ('resolved','informational')) ORDER BY due IS NULL,due,updated DESC`,
      )
      .all(owner, Number(all)),
  );
}
