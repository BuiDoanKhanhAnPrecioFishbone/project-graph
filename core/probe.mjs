#!/usr/bin/env node

import { copyFile, cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProbeKit } from './probe-kit.mjs';
import { appendHubLog, projectIdFor } from './hub.mjs';

const PRODUCT_ROOT = join(fileURLToPath(new URL('..', import.meta.url)));

function command(name, args, cwd) {
  return spawnSync(name, args, { cwd, encoding: 'utf8', windowsHide: true });
}

export function probeArgv(probe, cloneRoot) {
  const argv = probe.command ?? ['check', '--root', '{root}', '--base', 'HEAD', ...(probe.args ?? [])];
  return argv.map((arg) => String(arg).replaceAll('{root}', cloneRoot));
}

async function clone(root) {
  const dir = await mkdtemp(join(tmpdir(), 'project-graph-probe-'));
  const result = command('git', ['clone', '--quiet', '--no-hardlinks', root, dir], process.cwd());
  if (result.status !== 0) throw new Error(result.stderr || 'git clone failed');
  return dir;
}

// The probes run against the working .graph/ (not HEAD's), so a probe or twin file added without a commit runs.
// .graph/out/ is generated output and stays out of the copy.
export async function syncProbeGraph(source, destination) {
  const from = join(source, '.graph');
  if (!existsSync(from)) return false;
  const to = join(destination, '.graph');
  await rm(to, { recursive: true, force: true });
  await cp(from, to, {
    recursive: true,
    filter: (path) => relative(from, path).split(/[\\/]/)[0] !== 'out',
  });
  return true;
}

// True when the working .graph/ differs from HEAD's, ignoring generated output under .graph/out/.
export function graphDiffersFromHead(root) {
  const result = command('git', ['status', '--porcelain', '--untracked-files=all', '--', '.graph'], root);
  if (result.status !== 0) return false;
  return result.stdout.split(/\r?\n/).filter(Boolean)
    .some((line) => !/^.. \.graph\/out\//.test(line.replaceAll('\\', '/')));
}

export async function copyProbeCache(source, destination, probe = {}) {
  if (probe.cold) return false;
  const from = join(source, '.graph', 'out', 'index-cache.json');
  if (!existsSync(from)) return false;
  const to = join(destination, '.graph', 'out', 'index-cache.json');
  await mkdir(join(destination, '.graph', 'out'), { recursive: true });
  await copyFile(from, to);
  return true;
}

function parseArgs(argv) {
  const args = { only: null, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') args.root = argv[++i];
    else if (argv[i] === '--only') args.only = new Set(argv[++i].split(',').map((item) => item.trim()).filter(Boolean));
    else if (argv[i] === '--verbose') args.verbose = true;
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return args;
}

async function runOne(root, probe, verbose) {
  let cloneRoot;
  try {
    cloneRoot = await clone(root);
    await syncProbeGraph(root, cloneRoot);
    await copyProbeCache(root, cloneRoot, probe);
    await probe.edit(cloneRoot, createProbeKit());
    const started = Date.now();
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), ...probeArgv(probe, cloneRoot)], {
      cwd: PRODUCT_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, PG_HUB_RECORD: '0' },
    });
    const wallSeconds = Math.round((Date.now() - started) / 100) / 10;
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    const summary = output.split(/\r?\n/)[0] ?? '';
    // A check prints its own time on the summary line; any other command (probe `command`) is timed by the wall clock.
    const reported = Number(/· ([\d.]+) s$/.exec(summary)?.[1]);
    const duration = Number.isFinite(reported) ? reported : wallSeconds;
    const label = Number.isFinite(reported) ? 'check' : 'run';
    const expected = (probe.expect ?? []).every((pattern) => new RegExp(pattern).test(output));
    const forbidden = (probe.notExpect ?? []).some((pattern) => new RegExp(pattern).test(output));
    const reasons = [];
    if (result.status !== (probe.exit ?? 1)) reasons.push(`expected exit ${probe.exit ?? 1}, got ${result.status}`);
    if (!expected) reasons.push('an expected pattern is missing');
    if (forbidden) reasons.push('a forbidden pattern is present');
    if (probe.maxSeconds != null && !(duration < probe.maxSeconds)) reasons.push(`${duration} s is over the ${probe.maxSeconds} s limit`);
    if (reasons.length) {
      process.stdout.write(`FAIL ${probe.name}: ${reasons.join('; ')}\n${output}\n`);
      return false;
    }
    process.stdout.write(`PASS ${probe.name} (${label} ${duration} s${probe.cold ? '' : ', warm'})\n`);
    if (verbose) process.stdout.write(`${output}\n`);
    return true;
  } catch (error) {
    process.stdout.write(`FAIL ${probe.name}: ${error instanceof Error ? error.message : String(error)}\n`);
    return false;
  } finally {
    if (cloneRoot) await rm(cloneRoot, { recursive: true, force: true });
  }
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const root = args.root ?? process.cwd();
  const started = Date.now();
  const module = await import(pathToFileURL(join(root, '.graph', 'probes.mjs')).href);
  const probes = (module.default ?? []).filter((probe) => !args.only || args.only.has(probe.name) || args.only.has(probe.name.split(/\s+/)[0]));
  if (graphDiffersFromHead(root)) {
    process.stdout.write('probes ran with the uncommitted .graph/ (the working copy differs from HEAD)\n');
  }
  let passed = 0;
  for (const probe of probes) if (await runOne(root, probe, args.verbose)) passed++;
  const logResult = appendHubLog({
    project: projectIdFor(root),
    cmd: 'probe',
    exit: passed === probes.length ? 0 : 1,
    ms: Date.now() - started,
    counts: { pass: passed, fail: probes.length - passed },
  }, { root });
  if (!logResult.ok) process.stdout.write(`! ${logResult.warning}\n`);
  process.stdout.write(`probes: ${passed}/${probes.length} pass\n`);
  return passed === probes.length ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
