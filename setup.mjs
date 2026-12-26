// No project dependencies are loaded before installing the checked lockfile.
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = dirname(fileURLToPath(import.meta.url));
const offline = process.argv.includes('--offline');
const version = '10.34.9';
const win = process.platform === 'win32';
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
function stop(msg) {
  console.error(msg);
  process.exit(1);
}
if (Number(process.versions.node.split('.')[0]) < 24)
  stop('Use Node.js 26 from https://nodejs.org/ and try again.');
if (!existsSync(join(root, 'pnpm-lock.yaml')) || manifest.packageManager !== 'pnpm@' + version)
  stop('Missing or unexpected lockfile or package manager.');
const env = {
  ...process.env,
  npm_config_ignore_scripts: 'true',
  npm_config_audit: 'false',
  npm_config_fund: 'false',
};
if (offline) env.npm_config_offline = 'true';
function run(cmd, args) {
  const p = spawnSync(cmd, args, { cwd: root, env, stdio: 'inherit' });
  if (p.error || p.status !== 0)
    stop(
      'Installation paused. Check the required Node and npm versions, connectivity or local cache, then run this command again.',
    );
}
const built = existsSync(join(root, 'dist', 'cli.js')) && !existsSync(join(root, 'src', 'cli.ts'));
const install = [
  'install',
  '--frozen-lockfile',
  '--ignore-scripts',
  ...(built ? ['--prod'] : []),
  ...(offline ? ['--offline'] : []),
];
const local = win ? null : spawnSync('pnpm', ['--version'], { cwd: root, encoding: 'utf8', env });
if (local?.stdout?.trim() === version) run('pnpm', install);
else {
  const args = ['exec', '--yes', '--ignore-scripts', '--package=pnpm@' + version, '--', 'pnpm', ...install];
  if (win)
    run(process.execPath, [
      join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      ...args,
    ]);
  else run('npm', args);
}
if (!built) run(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json']);
run(process.execPath, ['dist/cli.js', 'check']);
console.log(
  [
    'Preparado · Ready. Use one private account name per campus.',
    '1. node dist/cli.js auth login --account campus --url https://tu-universidad.example.edu',
    '2. node dist/cli.js auth status --account campus',
    '3. node dist/cli.js install chatgpt --account campus',
    '   node dist/cli.js install generic --account campus',
    'Replace the example URL. Never share a login or tunnel. See README.md.',
  ].join('\n'),
);
