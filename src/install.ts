import { randomUUID } from 'node:crypto';
import { stateDir } from './lib/paths.js';
import { validAccount, validPack } from './lib/account.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync, lstatSync, renameSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir, platform } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { BlackboardError } from './lib/errors.js';

/**
 * MCP client registration.
 *
 * Every client stores server definitions in its own file, under its own key
 * (`mcpServers` vs `servers` vs TOML tables), so "install it in my editor" is
 * really six slightly different edits. This centralises them.
 */

export type ClientId =
  | 'chatgpt'
  | 'generic'
  | 'claude-code'
  | 'claude-desktop'
  | 'cursor'
  | 'codex'
  | 'vscode'
  | 'windsurf'
  | 'zed';

export interface ClientSpec {
  id: ClientId;
  label: string;
  /** Absolute config path, or null when the client is configured by CLI only. */
  configPath: string | null;
  /** Top-level key servers live under. */
  key: 'mcpServers' | 'servers' | 'context_servers';
  format: 'json' | 'toml';
  /** Shown instead of a file edit when the client prefers its own command. */
  command?: string;
  /** Project-scoped rather than user-scoped. */
  projectScoped?: boolean;
}

const home = homedir();
const isMac = platform() === 'darwin';
const isWin = platform() === 'win32';

function appSupport(...parts: string[]): string {
  if (isMac) return join(home, 'Library', 'Application Support', ...parts);
  if (isWin) return join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), ...parts);
  return join(process.env.XDG_CONFIG_HOME ?? join(home, '.config'), ...parts);
}

export const CLIENTS: Record<ClientId, ClientSpec> = {
  chatgpt: {
    id: 'chatgpt',
    label: 'ChatGPT via Secure MCP Tunnel (Bash)',
    configPath: null,
    key: 'mcpServers',
    format: 'json',
  },
  generic: { id: 'generic', label: 'MCP stdio', configPath: null, key: 'mcpServers', format: 'json' },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    configPath: join(home, '.claude.json'),
    key: 'mcpServers',
    format: 'json',
  },
  'claude-desktop': {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    configPath: appSupport('Claude', 'claude_desktop_config.json'),
    key: 'mcpServers',
    format: 'json',
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    configPath: join(home, '.cursor', 'mcp.json'),
    key: 'mcpServers',
    format: 'json',
  },
  codex: {
    id: 'codex',
    label: 'Codex CLI',
    configPath: join(home, '.codex', 'config.toml'),
    key: 'mcpServers',
    format: 'toml',
  },
  vscode: {
    id: 'vscode',
    label: 'VS Code',
    configPath: join(process.cwd(), '.vscode', 'mcp.json'),
    key: 'servers',
    format: 'json',
    projectScoped: true,
  },
  windsurf: {
    id: 'windsurf',
    label: 'Windsurf',
    configPath: join(home, '.codeium', 'windsurf', 'mcp_config.json'),
    key: 'mcpServers',
    format: 'json',
  },
  zed: {
    id: 'zed',
    label: 'Zed',
    configPath: join(home, '.config', 'zed', 'settings.json'),
    key: 'context_servers',
    format: 'json',
  },
};

export interface ServerEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface EntryOptions {
  allowWrites?: boolean;
  account?: string;
  pack?: string;
}
function entryName(opts: EntryOptions) {
  return opts.account === undefined
    ? 'blackboard_community'
    : 'blackboard_community_' + validAccount(opts.account);
}

// Pin the local build and state root. Clients do not necessarily inherit the
// shell's HOME, working directory, Node version or optional permissions.
export function serverEntry(opts: EntryOptions = {}): ServerEntry {
  const args = [
    fileURLToPath(new URL('./cli.js', import.meta.url)),
    'serve',
    '--student',
    '--state-root',
    resolve(stateDir()),
    '--pack',
    validPack(opts.pack ?? 'all'),
  ];
  if (opts.account !== undefined) args.push('--account', validAccount(opts.account));
  if (opts.allowWrites) args.push('--allow-writes');
  return {
    command: process.execPath,
    args,
    env: {
      BLACKBOARD_MCP_PROFILE: 'academic',
      BLACKBOARD_MCP_ACADEMIC_ACTIONS: opts.allowWrites ? '1' : '0',
    },
  };
}

export function tunnelCommand(entry: ServerEntry) {
  const parts = [entry.command, ...entry.args];
  // The tunnel client splits a command string. Do not interpolate shell
  // syntax or guess how quotes will be parsed by a different release.
  if (parts.some((part) => !/^[-a-zA-Z0-9._/:+@]+$/.test(part)))
    throw new BlackboardError(
      'BAD_INPUT',
      'For the Bash tunnel recipe, use absolute POSIX paths without spaces or shell punctuation. Generic stdio supports paths with spaces.',
    );
  return parts.join(' ');
}

export function tunnelRecipe(entry: ServerEntry, profile: string) {
  return [
    'tunnel-client init --sample sample_mcp_stdio_local --profile ' +
      profile +
      ' --tunnel-id "${TUNNEL_ID:?Set TUNNEL_ID}" --mcp-command "' +
      tunnelCommand(entry) +
      '"',
    'tunnel-client doctor --profile ' + profile + ' --explain',
    'tunnel-client run --profile ' + profile,
  ].join('\n');
}

/**
 * Per-client entry shape.
 *
 * Every client but Zed accepts `{command, args}` directly. Zed nests the launch
 * command under `command: {path, args}`. Its schema has shifted between
 * releases, so treat the Zed output as a starting point rather than gospel.
 */
function shapeFor(client: ClientSpec, entry: ServerEntry): Record<string, unknown> {
  if (client.id === 'zed') {
    return {
      source: 'custom',
      command: { path: entry.command, args: entry.args, ...(entry.env ? { env: entry.env } : {}) },
    };
  }
  return { ...entry };
}

/** Renders the TOML block Codex expects. */
export function tomlBlock(entry: ServerEntry, name = 'blackboard_community'): string {
  const lines = [
    '[mcp_servers.' + name + ']',
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map((a) => JSON.stringify(a)).join(', ')}]`,
  ];
  if (entry.env) {
    lines.push('');
    lines.push('[mcp_servers.' + name + '.env]');
    for (const [k, v] of Object.entries(entry.env)) {
      lines.push(`${k} = ${JSON.stringify(v)}`);
    }
  }
  return lines.join('\n');
}

export interface InstallResult {
  client: ClientSpec;
  written: boolean;
  path: string | null;
  snippet: string;
  note?: string;
}

/**
 * Registers the server with one client.
 *
 * JSON configs are merged rather than overwritten: these files hold the user's
 * other MCP servers and unrelated settings, and clobbering them to add one
 * entry would be indefensible. TOML is printed for the user to paste, since
 * merging TOML correctly needs a real parser.
 */
export function install(clientId: ClientId, opts: EntryOptions & { write?: boolean } = {}): InstallResult {
  const client = CLIENTS[clientId];
  if (!Object.hasOwn(CLIENTS, clientId) || !client) {
    throw new BlackboardError('BAD_INPUT', `Unknown client "${clientId}".`, {
      hint: `Known clients: ${Object.keys(CLIENTS).join(', ')}`,
    });
  }

  const entry = serverEntry(opts);
  const name = entryName(opts);
  if (clientId === 'chatgpt' || clientId === 'generic') {
    if (opts.write) throw new BlackboardError('BAD_INPUT', 'This client uses a preview only.');
    return {
      client,
      written: false,
      path: null,
      snippet: clientId === 'chatgpt' ? tunnelRecipe(entry, name) : JSON.stringify(entry, null, 2),
      note:
        clientId === 'chatgpt'
          ? 'Private use only. Follow guide/chatgpt.md for workspace access and runtime credentials. Never share this tunnel.'
          : 'Use this as a stdio server definition.',
    };
  }

  if (client.format === 'toml') {
    return {
      client,
      written: false,
      path: client.configPath,
      snippet: tomlBlock(entry, name),
      note: `Append this to ${client.configPath}. TOML is not merged automatically to avoid corrupting the file.`,
    };
  }

  const payload = shapeFor(client, entry);
  const snippet = JSON.stringify({ [client.key]: { [name]: payload } }, null, 2);

  if (!opts.write || !client.configPath) {
    return {
      client,
      written: false,
      path: client.configPath,
      snippet,
      note: client.command
        ? `Either run: ${client.command}\nOr merge the snippet into ${client.configPath}`
        : `Merge the snippet into ${client.configPath}`,
    };
  }

  // Merge into whatever is already there.
  let existing: Record<string, unknown> = {};
  if (existsSync(client.configPath)) {
    if (!lstatSync(client.configPath).isFile())
      throw new BlackboardError('BAD_INPUT', 'Expected a regular client configuration file.');
    try {
      existing = JSON.parse(readFileSync(client.configPath, 'utf8')) as Record<string, unknown>;
    } catch (cause) {
      throw new BlackboardError('BAD_INPUT', `${client.configPath} is not valid JSON.`, {
        hint: 'Fix or move the file, then retry. It was left untouched.',
        cause,
      });
    }
  }

  const isObject = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(existing) || (Object.hasOwn(existing, client.key) && !isObject(existing[client.key])))
    throw new BlackboardError('BAD_INPUT', 'Unexpected client configuration. Original preserved.');
  const bucket = (existing[client.key] as Record<string, unknown> | undefined) ?? {};
  const already = Object.hasOwn(bucket, name);
  bucket[name] = payload;
  existing[client.key] = bucket;

  mkdirSync(dirname(client.configPath), { recursive: true, mode: 0o700 });
  const tmp = client.configPath + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify(existing, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    renameSync(tmp, client.configPath);
  } finally {
    rmSync(tmp, { force: true });
  }

  return {
    client,
    written: true,
    path: client.configPath,
    snippet,
    note: `${already ? 'Updated' : 'Added'} the "${name}" server in ${client.configPath}. Restart ${client.label} to pick it up.`,
  };
}
