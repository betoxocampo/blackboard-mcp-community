import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, rmSync, renameSync, statSync } from 'node:fs';
import { sessionPath, stateDir, ensureDir } from '../lib/paths.js';
import { resolveKey, deleteKey } from '../lib/keyring.js';
import { BlackboardError, notAuthenticated } from '../lib/errors.js';
import { log } from '../lib/logger.js';

/**
 * AES-256-GCM envelope: [12-byte IV][16-byte auth tag][ciphertext].
 * Small enough to keep inline; avoids a crypto dependency.
 */
const IV_LEN = 12;
const TAG_LEN = 16;

export async function writeSecret(payload: unknown, expected?: string): Promise<string> {
  const key = await resolveKey();
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const envelope = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
  ensureDir(stateDir());
  // The MCP server and the CLI both write this file. Rename is atomic, so a
  // reader in the other process sees the old session or the new one, never a
  // half-written file that fails to decrypt.
  const file = sessionPath();
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, envelope, { mode: 0o600, flag: 'wx' });
  try {
    const revision = fileRevision(tmp);
    // Key lookup is asynchronous. Never publish a response over a logout or
    // another login that happened while we were preparing it.
    if (expected !== undefined && expected !== storedRevision()) throw notAuthenticated();
    renameSync(tmp, file);
    log.debug('Session written', { bytes: envelope.length });
    return revision;
  } finally {
    rmSync(tmp, { force: true });
  }
}

function fileRevision(file: string): string {
  const st = statSync(file, { bigint: true });
  return `${st.dev}:${st.ino}:${st.mtimeNs}`;
}

export function storedRevision(): string | null {
  try {
    return fileRevision(sessionPath());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function readSecret<T>(): Promise<T | null> {
  const file = sessionPath();
  if (!existsSync(file)) return null;
  const envelope = readFileSync(file);
  if (envelope.length < IV_LEN + TAG_LEN) {
    throw new BlackboardError('INTERNAL', 'Stored session file is truncated.', {
      hint: 'Run `blackboard-mcp-community auth logout --purge` then sign in again.',
    });
  }
  const key = await resolveKey(false);
  const iv = envelope.subarray(0, IV_LEN);
  const tag = envelope.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ciphertext = envelope.subarray(IV_LEN + TAG_LEN);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8')) as T;
  } catch (cause) {
    // Wrong key almost always means the keychain entry was removed or the
    // state dir was copied between machines.
    throw new BlackboardError('NOT_AUTHENTICATED', 'Could not decrypt the stored session.', {
      hint: 'The encryption key no longer matches. Run `blackboard-mcp-community auth logout --purge`, then `blackboard-mcp-community auth login`.',
      cause,
    });
  }
}

export async function purgeSecret(alsoKey = false): Promise<void> {
  rmSync(sessionPath(), { force: true });
  if (alsoKey) await deleteKey();
}
