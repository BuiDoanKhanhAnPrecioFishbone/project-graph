import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, lstatSync, readFileSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PRODUCT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const COPY_PATHS = ['bin', 'core', 'plugins', 'presets', 'probes', 'skill', 'package.json', 'LICENSE'];

export function installHome() {
  return resolve(process.env.PG_HOME || join(homedir(), '.project-graph'));
}

function gitSha(root) {
  const result = spawnSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], {
    encoding: 'utf8', windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : 'unknown';
}

export function versionInfo(root = PRODUCT_ROOT) {
  const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const directory = resolve(root);
  const match = /versions[\\/](\d+\.\d+\.\d+-[0-9a-f]+)$/.exec(directory);
  return {
    version: packageJson.version,
    sha: match?.[1].split('-').at(-1) ?? gitSha(root),
  };
}

function cleanProduct(root) {
  const result = spawnSync('git', ['-C', root, 'status', '--porcelain'], {
    encoding: 'utf8', windowsHide: true,
  });
  if (result.status !== 0) throw new Error('pg install requires a git product tree');
  if (result.stdout.trim()) throw new Error('pg install requires a clean product git tree');
}

async function pointCurrent(home, target) {
  const current = join(home, 'current');
  await rm(current, { recursive: true, force: true });
  await rm(join(home, 'current.json'), { force: true });
  try {
    symlinkSync(target, current, process.platform === 'win32' ? 'junction' : 'dir');
    return { mode: process.platform === 'win32' ? 'junction' : 'symlink', path: current };
  } catch {
    await writeFile(join(home, 'current.json'), `${JSON.stringify({ path: target }, null, 2)}\n`);
    return { mode: 'pointer', path: join(home, 'current.json') };
  }
}

async function writeShim(home) {
  const shim = [
    '#!/usr/bin/env node',
    "import { existsSync, readFileSync } from 'node:fs';",
    "import { dirname, join, resolve } from 'node:path';",
    "import { fileURLToPath, pathToFileURL } from 'node:url';",
    "const home = resolve(dirname(fileURLToPath(import.meta.url)), '..');",
    "let target = join(home, 'current', 'bin', 'pg.mjs');",
    "if (!existsSync(target)) {",
    "  const pointer = JSON.parse(readFileSync(join(home, 'current.json'), 'utf8'));",
    "  target = join(pointer.path, 'bin', 'pg.mjs');",
    '}',
    'const cli = await import(pathToFileURL(target).href);',
    'process.exitCode = await cli.main(process.argv.slice(2));',
    '',
  ].join('\n');
  await mkdir(join(home, 'bin'), { recursive: true });
  await writeFile(join(home, 'bin', 'pg.mjs'), shim);
}

export async function installMain(argv = []) {
  if (argv.length) throw new Error(`unknown install argument: ${argv[0]}`);
  cleanProduct(PRODUCT_ROOT);
  const { version, sha } = versionInfo(PRODUCT_ROOT);
  const home = installHome();
  const target = join(home, 'versions', `${version}-${sha}`);
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const path of COPY_PATHS) {
    await cp(join(PRODUCT_ROOT, path), join(target, path), { recursive: true });
  }
  const current = await pointCurrent(home, target);
  await writeShim(home);
  return { version, sha, target, current };
}

export function installedCliPath(home = installHome()) {
  const current = join(home, 'current', 'bin', 'pg.mjs');
  if (existsSync(current)) return current;
  if (!existsSync(join(home, 'current.json'))) return null;
  const pointer = JSON.parse(readFileSync(join(home, 'current.json'), 'utf8'));
  return join(pointer.path, 'bin', 'pg.mjs');
}
