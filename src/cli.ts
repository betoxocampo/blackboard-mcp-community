#!/usr/bin/env node
import { configureStudent, validAccount, validPack } from './lib/account.js';
import { readHealthStatus } from './tools/health.js';
import { startStdio, SERVER_VERSION } from './server.js';
import { login } from './auth/login.js';
import { discoverProfiles, discoverInstances } from './auth/browsers.js';
import { refreshSession } from './auth/saml.js';
import { importHar } from './auth/har.js';
import { Session, logout } from './auth/session.js';
import { loadConfigOrNull } from './config.js';
import { BlackboardClient, courseLabel } from './client/index.js';
import { HttpClient } from './client/http.js';
import { expand, loadEndpoints, DEFAULT_ENDPOINTS } from './client/endpoints.js';
import { BlackboardError, toBlackboardError } from './lib/errors.js';
import { setLogLevel, type LogLevel } from './lib/logger.js';

import { fmtBytes } from './lib/files.js';
import { install, CLIENTS, type ClientId } from './install.js';

/** Writes to stderr: stdout belongs to the JSON-RPC stream. */
const out = (s = ''): void => void process.stderr.write(`${s}\n`);

interface Flags {
  _: string[];
  [key: string]: string | boolean | string[] | undefined;
}

const valueFlags = new Set(['url', 'profile', 'account', 'cookie', 'pack', 'state-root', 'log-level']);
const switches = new Set([
  'version',
  'help',
  'student',
  'allow-writes',
  'write',
  'purge',
  'paste',
  'no-browser',
  'no-session',
  'verbose',
]);
const allowedOptions: Record<string, string[]> = {
  serve: ['student', 'stateRoot', 'pack', 'allowWrites'],
  check: ['pack', 'allowWrites'],
  install: ['write', 'allowWrites', 'pack'],
  'auth login': ['url', 'profile', 'paste', 'cookie', 'noBrowser'],
  'auth logout': ['purge'],
  'har import': ['url', 'noSession', 'verbose'],
};

function parseArgs(argv: string[]): Flags {
  const flags: Flags = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) {
      flags._.push(arg);
      continue;
    }
    const [raw = '', ...parts] = arg.slice(2).split('=');
    if (!valueFlags.has(raw) && !switches.has(raw)) {
      throw new BlackboardError('BAD_INPUT', 'Unknown option. Use --help to check the spelling.');
    }
    const key = raw.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    if (Object.hasOwn(flags, key)) throw new BlackboardError('BAD_INPUT', 'Duplicate option --' + raw);
    if (switches.has(raw)) {
      if (parts.length) throw new BlackboardError('BAD_INPUT', 'Use --' + raw + ' without a value.');
      flags[key] = true;
      continue;
    }
    const value = parts.length ? parts.join('=') : argv[++i];
    if (!value?.trim() || value.startsWith('--'))
      throw new BlackboardError('BAD_INPUT', 'Missing value for --' + raw);
    flags[key] = value;
  }
  const [command = 'serve', sub] = flags._;
  const target = command === 'auth' || command === 'har' ? command + ' ' + sub : command;
  const allowed = new Set([
    '_',
    'help',
    'version',
    'account',
    'logLevel',
    ...(Object.hasOwn(allowedOptions, target) ? allowedOptions[target]! : []),
  ]);
  if (Object.keys(flags).some((key) => !allowed.has(key))) {
    throw new BlackboardError('BAD_INPUT', 'This option does not apply to that command. Check --help.');
  }
  const max = command === 'har' ? 3 : ['auth', 'install', 'endpoints'].includes(command) ? 2 : 1;
  if (flags._.length > max) throw new BlackboardError('BAD_INPUT', 'Too many arguments. Check --help.');
  if (flags.logLevel && !['silent', 'error', 'warn', 'info', 'debug'].includes(String(flags.logLevel))) {
    throw new BlackboardError('BAD_INPUT', 'Invalid log level.');
  }
  return flags;
}

const HELP = `blackboard-mcp-community v${SERVER_VERSION}. Blackboard Learn over MCP

USAGE
  blackboard-mcp-community [serve]                Run the MCP server on stdio (default)
  blackboard-mcp-community auth login             Sign in (imports from your browser automatically)
  blackboard-mcp-community auth status            Show session and connectivity status
  blackboard-mcp-community auth browsers          List browser profiles and Blackboard sessions found
  blackboard-mcp-community auth refresh           Renew the session now, without signing in
  blackboard-mcp-community auth logout [--purge]  Forget the session (--purge also drops the key)
  blackboard-mcp-community har import <file.har>  Learn this tenant's endpoints from a recording
  blackboard-mcp-community doctor                 Diagnose configuration and connectivity
  blackboard-mcp-community install [client]       Show client configuration
  blackboard-mcp-community check [--allow-writes] Test the selected catalog offline without sending anything
  blackboard-mcp-community courses                List your courses (quick check)
  blackboard-mcp-community endpoints [filter]     Show the endpoint map

AUTH LOGIN
  By default this reads the session straight out of your signed-in browser -
  no URLs, no cookies, no DevTools. It also captures your institution's
  identity-provider cookies. Renewal depends on your institution and may
  require interactive sign-in.

  --url <origin>       Pin a specific instance (otherwise auto-detected)
  --profile <name>     Use a specific browser profile, e.g. --profile "Profile 3"
  --paste              Paste a cURL/Cookie header instead of importing a browser session
  Keep session material out of shell arguments and chat.
  --no-browser         Use manual input without reading or opening a browser

HAR IMPORT
  --url <origin>       Override the auto-detected instance
  --no-session         Do not import cookies even if the HAR contains them
  --verbose            List every unmapped endpoint found

INSTALL
  blackboard-mcp-community install               Show local client configurations
  blackboard-mcp-community install cursor --write   Merge into Cursor's config
  blackboard-mcp-community install chatgpt --account campus   Private tunnel recipe
  blackboard-mcp-community install generic --account campus   Generic stdio entry
  --write              Edit the selected JSON client file
  --allow-writes       Enable academic actions in the entry

  Clients: ${Object.keys(CLIENTS).join(', ')}

GLOBAL
  --account campus     Separate local state for one account. Reuse the name on every command.
  --pack <name>        all (default), core, campus, planning, materials, marks, work, community
  --log-level <level>  silent | error | warn | info | debug
  --version, --help

ENVIRONMENT
  BLACKBOARD_URL                    Instance origin (overrides stored config)
  BLACKBOARD_COOKIE                 Session cookie for non-interactive login
  BLACKBOARD_MCP_ACADEMIC_ACTIONS=1 Enable academic actions (off by default)
  BLACKBOARD_MCP_DOWNLOAD_DIR       Where downloaded files go
  BLACKBOARD_MCP_MAX_DOWNLOAD_BYTES Per-file download ceiling
  BLACKBOARD_MCP_LOG_LEVEL          Same as --log-level
  BLACKBOARD_MCP_HOME               State directory (default ~/.blackboard-mcp-community)
  BLACKBOARD_MCP_PROFILE=standard   Opt into the broader catalog (default: academic)
`;

async function main(): Promise<number> {
  const flags = parseArgs(process.argv.slice(2));

  if (flags.logLevel && typeof flags.logLevel === 'string') {
    setLogLevel(flags.logLevel as LogLevel);
  }
  if (flags.version) {
    out(SERVER_VERSION);
    return 0;
  }
  if (flags.help) {
    out(HELP);
    return 0;
  }

  const [command, sub, ...rest] = flags._;
  if (flags.account !== undefined) validAccount(flags.account);
  const serving = !command || command === 'serve';
  if (serving && flags.pack === undefined && process.env.BLACKBOARD_MCP_PACK) {
    flags.pack = validPack(process.env.BLACKBOARD_MCP_PACK);
  }
  if (flags.pack !== undefined) validPack(flags.pack);
  if (flags.stateRoot !== undefined && (flags.student !== true || typeof flags.stateRoot !== 'string')) {
    throw new BlackboardError('BAD_INPUT', 'A generated student entry requires an absolute state root.');
  }
  if (
    command !== 'install' &&
    (flags.account !== undefined || flags.student !== undefined || (serving && flags.allowWrites))
  ) {
    configureStudent({
      account: flags.account as string | undefined,
      root: flags.stateRoot as string | undefined,
      pack: flags.pack as string | undefined,
      actions: flags.allowWrites === true,
    });
  } else if (flags.pack !== undefined) process.env.BLACKBOARD_MCP_PACK = validPack(flags.pack);

  switch (command) {
    case undefined:
    case 'serve':
      await startStdio();
      return -1; // Long-running; never resolves normally.

    case 'auth':
      return authCommand(sub, flags);

    case 'har':
      if (sub !== 'import') {
        out('Usage: blackboard-mcp-community har import <file.har>');
        return 2;
      }
      return harImportCommand(rest[0], flags);

    case 'check': {
      const { checkInstallation } = await import('./lib/check.js');
      out(await checkInstallation(flags.pack as string | undefined, flags.allowWrites === true));
      return 0;
    }
    case 'doctor':
      return doctorCommand();

    case 'install':
      return installCommand(sub, flags);

    case 'courses':
      return coursesCommand();

    case 'endpoints':
      return endpointsCommand(sub);

    case 'help':
      out(HELP);
      return 0;

    default:
      out('Unknown command.');
      out(HELP);
      return 2;
  }
}

async function authCommand(sub: string | undefined, flags: Flags): Promise<number> {
  switch (sub) {
    case 'login': {
      const result = await login({
        url: typeof flags.url === 'string' ? flags.url : undefined,
        cookie: typeof flags.cookie === 'string' ? flags.cookie : undefined,
        noBrowser: flags.noBrowser === true,
        paste: flags.paste === true,
        profile: typeof flags.profile === 'string' ? flags.profile : undefined,
      });
      out('');
      out('Account verified.');
      out(`Imported by: ${result.source === 'browser' ? 'browser (automatic)' : 'manual paste'}`);
      if (result.refreshed) {
        out('             (the browser session had expired and was renewed silently)');
      }
      out(
        result.canAutoRefresh
          ? 'Silent renewal verified during login. Future access remains subject to SSO policy.'
          : 'Silent renewal unverified. Interactive sign-in may be needed after expiry.',
      );
      return 0;
    }

    case 'status': {
      const config = loadConfigOrNull();
      const session = await Session.tryLoad();
      if (!config || !session) {
        out('Not signed in. Run `blackboard-mcp-community auth login`.');
        return 1;
      }
      out('Last verified renewal: ' + (session.lastVerifiedRenewalAt ?? 'not demonstrated'));
      out(`Captured:  ${session.capturedAt.toISOString()} (${session.ageHours.toFixed(1)}h ago)`);
      out(`Writes:    ${config.allowWrites ? 'ENABLED' : 'read-only'}`);
      out(`Auto-refresh: ${await autoRefreshSummary(session)}`);

      const health = await readHealthStatus();
      if (health.authentication !== 'valid') {
        out('Identity could not be verified (' + health.probeErrors.join(', ') + ').');
        return 1;
      }
      out('Identity verified.');
      if (health.ttlSeconds === null) {
        out('Session lifetime unavailable (' + health.probeErrors.join(', ') + ').');
      } else {
        out('Expires in approximately ' + Math.ceil(health.ttlSeconds / 60) + ' min.');
      }
      return 0;
    }

    case 'browsers': {
      const profiles = discoverProfiles();
      if (profiles.length === 0) {
        out('No browser profiles found.');
        return 1;
      }
      out('');
      out('Browser profiles on this machine:');
      for (const p of profiles) out(`  ${p.family.padEnd(9)} ${p.label}`);
      out('');
      out('Scanning for Blackboard sessions...');
      const found = await discoverInstances(profiles);
      if (found.length === 0) {
        out('  none. Sign in to Blackboard in your browser, then retry');
        return 1;
      }
      out('');
      for (const f of found) {
        out(`  ${f.hasBbRouter ? 'session ' : 'partial '} ${f.host.padEnd(30)} ${f.profile.label}`);
      }
      out('');
      out('Run `blackboard-mcp-community auth login` to import the best match automatically.');
      return 0;
    }

    case 'refresh': {
      const session = await Session.tryLoad();
      if (!session) {
        out('Not signed in. Run `blackboard-mcp-community auth login`.');
        return 1;
      }
      out('Checking SSO renewal...');
      const result = await refreshSession(session, { force: true });
      if (result.adopted) {
        out('Picked up a newer stored session. This check did not verify renewal.');
        return 1;
      }
      if (result.ok) {
        out('Session renewed. No sign-in needed.');
        return 0;
      }
      out('Renewal could not be verified.');
      if (result.needsInteractiveLogin) {
        out('');
        out('Your identity provider wants a real sign-in. Open Blackboard in your');
        out('browser, sign in, then run `blackboard-mcp-community auth login` again.');
      } else if (session.idpHosts.length === 0) {
        out('');
        out('This session has no identity-provider cookies, so it cannot be renewed');
        out('silently. Re-run `blackboard-mcp-community auth login` (without --paste) to import');
        out('them from your browser.');
      }
      return 1;
    }

    case 'logout': {
      await logout(flags.purge === true);
      out(flags.purge ? 'Session and encryption key removed.' : 'Session removed.');
      return 0;
    }

    default:
      out('Usage: blackboard-mcp-community auth <login|status|browsers|refresh|logout>');
      return 2;
  }
}

/**
 * Whether silent renewal can actually work, not merely which provider is pinned.
 * A pinned provider with no stored cookies cannot renew, and saying "enabled"
 * there hides the problem until the session expires.
 */
async function autoRefreshSummary(session: Session): Promise<string> {
  return (await session.canAutoRefresh())
    ? 'provider material present, renewal not guaranteed'
    : 'provider material unavailable';
}

async function harImportCommand(file: string | undefined, flags: Flags): Promise<number> {
  if (!file) {
    out('Usage: blackboard-mcp-community har import <file.har> [--url <origin>] [--no-session]');
    return 2;
  }

  const result = await importHar(file, {
    url: typeof flags.url === 'string' ? flags.url : undefined,
    captureSession: flags.noSession !== true,
  });

  out('');
  out(`Instance detected:  ${result.baseUrl}`);
  out(`Entries scanned:    ${result.entries} (${result.apiEntries} Blackboard API calls)`);
  out(`Endpoints confirmed: ${result.confirmed.length}`);
  out(`Endpoints corrected: ${result.overrides.length}`);
  out(`Endpoints unseen:    ${result.unseen.length}`);
  out(`Unmapped API paths:  ${result.unmapped.length}`);
  out('');

  if (result.overrides.length > 0) {
    out('Corrections written to the endpoint profile:');
    for (const o of result.overrides) {
      out(`  ${o.operation}`);
      out(`    was: ${o.from}`);
      out(`    now: ${o.to}`);
    }
    out('');
  }

  if (result.unseen.length > 0) {
    out(`Not exercised by this recording (defaults kept): ${result.unseen.join(', ')}`);
    out('');
  }

  if (flags.verbose && result.unmapped.length > 0) {
    out('Endpoints present in the recording but not modelled by this package:');
    for (const u of result.unmapped) {
      out(`  ${String(u.count).padStart(4)}x  ${u.method.padEnd(6)} ${u.path}`);
    }
    out('');
    out('Reach any of these with the `bb_raw_request` tool.');
    out('');
  }

  out(
    result.sessionCaptured
      ? 'A session was recovered from the HAR. You are signed in.'
      : 'No usable cookies in the HAR (current Chrome strips them). Run `blackboard-mcp-community auth login` to sign in.',
  );
  return 0;
}

async function doctorCommand(): Promise<number> {
  let problems = 0;
  const ok = (label: string, detail = '') => out(`  OK    ${label}${detail ? `. ${detail}` : ''}`);
  const bad = (label: string, detail = '') => {
    problems += 1;
    out(`  FAIL  ${label}${detail ? `. ${detail}` : ''}`);
  };
  const warn = (label: string, detail = '') => out(`  WARN  ${label}${detail ? `. ${detail}` : ''}`);

  out('');
  out(`blackboard-mcp-community v${SERVER_VERSION} diagnostics`);
  out('');
  out('Environment');
  ok('node', process.version);

  out('');
  out('Configuration');
  const config = loadConfigOrNull();
  if (!config) {
    bad('config', 'no instance configured. Run `blackboard-mcp-community auth login`');
  } else {
    ok('instance', 'configured');
    ok('page size', String(config.pageSize));
    ok('max download', fmtBytes(config.maxDownloadBytes));
    if (config.allowWrites) warn('writes', 'ENABLED: tools may modify Blackboard state');
    else ok('writes', 'disabled (read-only)');
  }

  out('');
  out('Endpoints');
  const active = loadEndpoints();
  const overridden = Object.entries(active).filter(
    ([op, tmpl]) => tmpl !== DEFAULT_ENDPOINTS[op as keyof typeof DEFAULT_ENDPOINTS],
  );
  ok('operations', String(Object.keys(active).length));
  if (overridden.length > 0) {
    warn('overrides active', overridden.map(([op]) => op).join(', '));
  } else {
    ok('overrides', 'none (using built-in defaults)');
  }

  out('');
  out('Session');
  const session = await Session.tryLoad();
  if (!session) {
    bad('session', 'none stored. Run `blackboard-mcp-community auth login`');
  } else {
    ok('captured', `${session.capturedAt.toISOString()} (${session.ageHours.toFixed(1)}h ago)`);
    ok('stored session', 'present');
    if (!session.xsrfToken) warn('xsrf token', 'absent: write operations will likely fail');
    else ok('xsrf token', 'present');
    if (await session.canAutoRefresh()) ok('provider material', 'present, renewal not guaranteed');
    else warn('auto-refresh', 'unavailable. Interactive sign-in may be needed after expiration.');
    if (config && session.baseUrl !== config.baseUrl) {
      bad('instance match', 'different instance');
    }
  }

  if (config && session && config.baseUrl === session.baseUrl) {
    out('');
    out('Connectivity');
    try {
      const http = new HttpClient(session, config);
      const started = Date.now();
      const me = await http.json<{ id: string; userName?: string }>({
        path: expand('self'),
        retries: 0,
      });
      if (!me.id || me.id !== session.user?.id) throw new Error('Unverified identity');
      ok('users/me', 'verified in ' + (Date.now() - started) + 'ms');

      const client = new BlackboardClient(http, config);
      const secs = await client.sessionSecondsRemaining().catch(() => -1);
      if (secs > 0) ok('session ttl', `${Math.round(secs / 60)} min remaining`);
      else warn('session ttl', 'could not read');

      const courses = await client.listCourses({});
      ok('courses', `${courses.length} enrolled`);
    } catch (err) {
      bad('live request', toBlackboardError(err).describe());
    }
  }

  out('');
  out(problems === 0 ? 'No problems found.' : `${problems} problem(s) found.`);
  out('');
  return problems === 0 ? 0 : 1;
}

async function coursesCommand(): Promise<number> {
  const client = await BlackboardClient.create();
  const memberships = await client.listCourses({});
  out('');
  for (const m of memberships) {
    const id = (m.course?.id ?? m.courseId).padEnd(12);
    const term = m.course?.term?.name ? ` [${m.course.term.name}]` : '';
    out(`  ${id} ${courseLabel(m.course)}${term}`);
  }
  out('');
  out(`${memberships.length} course(s).`);
  return 0;
}

function endpointsCommand(filter: string | undefined): number {
  const active = loadEndpoints();
  const needle = filter?.toLowerCase();
  out('');
  let n = 0;
  for (const [op, tmpl] of Object.entries(active)) {
    if (needle && !`${op} ${tmpl}`.toLowerCase().includes(needle)) continue;
    const changed = tmpl !== DEFAULT_ENDPOINTS[op as keyof typeof DEFAULT_ENDPOINTS] ? ' *' : '';
    out(`  ${op.padEnd(26)} ${tmpl}${changed}`);
    n += 1;
  }
  out('');
  out(`${n} endpoint(s). Entries marked * are overridden by a local profile.`);
  return 0;
}

function installCommand(clientArg: string | undefined, flags: Flags): number {
  if (flags.write && !clientArg)
    throw new BlackboardError('BAD_INPUT', 'Specify one JSON client with --write.');
  const opts = {
    account: flags.account as string | undefined,
    pack: flags.pack as string | undefined,
    write: flags.write === true,
    allowWrites: flags.allowWrites === true,
  };

  const ids = clientArg
    ? [clientArg as ClientId]
    : (Object.keys(CLIENTS) as ClientId[]).filter((id) => id !== 'chatgpt');

  for (const id of ids) {
    if (!Object.hasOwn(CLIENTS, id)) {
      out(`Unknown client. Known: ${Object.keys(CLIENTS).join(', ')}`);
      return 2;
    }
    if (opts.write && CLIENTS[id].format === 'toml') {
      throw new BlackboardError(
        'BAD_INPUT',
        'TOML needs a manual merge. Run install codex without --write to see the entry.',
      );
    }
    const result = install(id, opts);
    if (clientArg === 'generic') {
      process.stdout.write(result.snippet + '\n');
      return 0;
    }
    out('');
    out(`### ${result.client.label}${result.client.projectScoped ? ' (project-scoped)' : ''}`);
    if (result.path) out(`Config: ${result.path}`);
    out('');
    out(result.snippet);
    if (result.note) {
      out('');
      out(result.note);
    }
  }

  if (!clientArg) {
    out('');
    out('Pass a client name and --write to apply automatically, e.g.:');
    out('  blackboard-mcp-community install cursor --write');
  }
  out('');
  return 0;
}

main()
  .then((code) => {
    if (code >= 0) process.exit(code);
  })
  .catch((err) => {
    out('');
    const error = toBlackboardError(err);
    out(
      error.code === 'INTERNAL'
        ? 'Unexpected local error. Check permissions and installation.'
        : error.describe(),
    );
    out('');
    process.exit(1);
  });
