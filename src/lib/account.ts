import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { BlackboardError } from './errors.js';
import { stateDir } from './paths.js';

export const groups = ['all', 'core', 'campus', 'planning', 'materials', 'marks', 'work', 'community'];
export function validPack(value: unknown): string {
  if (typeof value !== 'string' || !groups.includes(value))
    throw new BlackboardError('BAD_INPUT', 'Select a pack from ' + groups.join(', '));
  return value;
}
export function validAccount(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^[a-z][a-z0-9_-]{0,31}$/.test(value) ||
    /^(com[0-9]|lpt[0-9]|con|nul|aux|prn)$/.test(value)
  ) {
    throw new BlackboardError(
      'BAD_INPUT',
      'Use a short local account name starting with a lowercase letter. Allowed characters are a-z, 0-9, underscore and hyphen.',
    );
  }
  return value;
}

// Each CLI process is bound to a single account before any storage access.
// Keep the legacy key name for installations without a named account.
let keyName = 'session-encryption-key';
export function keychainAccount() {
  return keyName;
}

export function configureStudent(options: {
  account?: string;
  root?: string;
  pack?: string;
  actions?: boolean;
}) {
  const root = options.root ?? resolve(stateDir());
  if (!isAbsolute(root) || /[\r\n]/.test(root))
    throw new BlackboardError('BAD_INPUT', 'State root must be an absolute path.');
  if (options.account !== undefined) {
    const dir = join(root, 'accounts', validAccount(options.account));
    keyName = 'account-' + createHash('sha256').update(dir).digest('hex');
    process.env.BLACKBOARD_MCP_HOME = dir;
    // Never silently reuse another account's overrides.
    for (const variable of [
      'BLACKBOARD_URL',
      'BLACKBOARD_COOKIE',
      'BLACKBOARD_MCP_DOWNLOAD_DIR',
      'BLACKBOARD_MCP_LOCAL_PROBE',
      'BLACKBOARD_MCP_HISTORY_FILE',
    ])
      delete process.env[variable];
  } else process.env.BLACKBOARD_MCP_HOME = root;
  delete process.env.CONTROL_PLANE_API_KEY;
  process.env.BLACKBOARD_MCP_PROFILE = 'academic';
  process.env.BLACKBOARD_MCP_ACADEMIC_ACTIONS = options.actions ? '1' : '0';
  process.env.BLACKBOARD_MCP_ALLOW_WRITES = '0';
  process.env.BLACKBOARD_MCP_PACK = validPack(options.pack ?? 'all');
}
