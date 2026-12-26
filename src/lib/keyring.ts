import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { rmSync, readFileSync, writeFileSync, existsSync, lstatSync } from 'node:fs';
import { platform } from 'node:os';
import { keyfilePath, stateDir, ensureDir } from './paths.js';
import { notAuthenticated } from './errors.js';
import { keychainAccount } from './account.js';
import { log } from './logger.js';

const run = promisify(execFile);

const SERVICE = 'blackboard-mcp-community';


/**
 * Resolves the 32-byte key used to encrypt the session at rest.
 *
 * Preference order:
 *   1. OS keychain (macOS `security`, Linux `secret-tool`). Key never touches disk.
 *   2. A 0600 keyfile under the state dir. Portable fallback.
 *
 * The fallback is deliberately not treated as a failure: it is still strictly
 * better than a plaintext session file, and it keeps the package dependency-free
 * (no native `keytar` build step, which is a common install blocker).
 */
export async function resolveKey(create = true): Promise<Buffer> {
  const fromOs = await readFromOsKeychain();
  if (fromOs) return fromOs;
  if (existsSync(keyfilePath())) return readOrCreateKeyfile();
  // Do not replace a temporarily inaccessible key during a read.
  if (!create) throw notAuthenticated();
  const generated = randomBytes(32);
  if (await writeToOsKeychain(generated)) return generated;

  return readOrCreateKeyfile();
}

async function readFromOsKeychain(): Promise<Buffer | null> {
  try {
    if (platform() === 'darwin') {
      const { stdout } = await run('security', [
        'find-generic-password', '-s', SERVICE, '-a', keychainAccount(), '-w',
      ]);
      const hex = stdout.trim();
      if (hex.length === 64) return Buffer.from(hex, 'hex');
      return null;
    }
    if (platform() === 'linux') {
      const { stdout } = await run('secret-tool', [
        'lookup', 'service', SERVICE, 'account', keychainAccount(),
      ], { timeout: 5000 });
      const hex = stdout.trim();
      if (hex.length === 64) return Buffer.from(hex, 'hex');
      return null;
    }
  } catch {
    // Not found, or the tool is unavailable. Fall through to the next strategy.
  }
  return null;
}

async function writeToOsKeychain(key: Buffer): Promise<boolean> {
  const hex = key.toString('hex');
  try {
    if (platform() === 'darwin') {
      await run('security', [
        'add-generic-password', '-s', SERVICE, '-a', keychainAccount(), '-w', hex, '-U',
      ]);
      log.debug('Stored session key in macOS keychain');
      return true;
    }
    if (platform() === 'linux') {
      const pending = run('secret-tool', [
        'store', '--label=Blackboard MCP session key',
        'service', SERVICE, 'account', keychainAccount(),
      ], { timeout: 5000 });
      pending.child.stdin?.on('error', () => {}).end(hex);
      await pending;
      log.debug('Stored session key in Secret Service');
      return true;
    }
  } catch {
    log.debug('OS keychain unavailable; using keyfile fallback');
  }
  return false;
}

function readOrCreateKeyfile(): Buffer {
  const path = keyfilePath();
  if (existsSync(path)) {
    if (!lstatSync(path).isFile()) throw new Error('Unexpected local key file');
    const hex = readFileSync(path, 'utf8').trim();
    if (/^[\da-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
    throw new Error('Invalid local key file');
  }
  ensureDir(stateDir());
  const key = randomBytes(32);
  try { writeFileSync(path, key.toString('hex'), { mode: 0o600, flag:'wx' }); }
  catch(error) {
    if((error as NodeJS.ErrnoException).code==='EEXIST') return readOrCreateKeyfile();
    throw error;
  }
  return key;
}

/** Removes the key from wherever it lives. Used by `auth logout --purge`. */
export async function deleteKey(): Promise<void> {
  rmSync(keyfilePath(), { force: true });
  try {
    if (platform() === 'darwin') {
      await run('security', ['delete-generic-password', '-s', SERVICE, '-a', keychainAccount()]);
    } else if (platform() === 'linux') {
      await run('secret-tool', ['clear', 'service', SERVICE, 'account', keychainAccount()]);
    }
  } catch {
    // Nothing stored; not an error.
  }
}
