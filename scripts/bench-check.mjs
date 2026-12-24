#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--root') args.root = resolve(argv[++index] ?? '');
    else if (arg === '--base') args.base = argv[++index];
    else if (arg === '--plan') args.plan = argv[++index];
    else if (arg === '--step') args.step = argv[++index];
    else if (arg === '--runs') args.runs = Number(argv[++index] ?? 5);
    else if (arg === '--cold') args.cold = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!args.root || !args.base) throw new Error('--root and --base are required');
  if (!Number.isInteger(args.runs) || args.runs < 1) throw new Error('--runs must be a positive integer');
  return args;
}

function percentile(values, fraction) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function runCheck(cli, args) {
  return new Promise((resolveRun, reject) => {
    const childArgs = [
      cli,
      'check',
      '--root',
      args.root,
      '--base',
      args.base,
      ...(args.plan ? ['--plan', args.plan] : []),
      ...(args.step ? ['--step', args.step] : []),
      '--json',
    ];
    const started = process.hrtime.bigint();
    const child = spawn(process.execPath, childArgs, {
      env: { ...process.env, PG_TIMING: '1' },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (exitCode) => {
      try {
        const phases = {};
        for (const line of stderr.split(/\r?\n/)) {
          const match = /^pg timing (\S+) (\d+) ms$/.exec(line);
          if (match) phases[match[1]] = Number(match[2]);
        }
        resolveRun({
          ms: Number(process.hrtime.bigint() - started) / 1e6,
          exitCode,
          result: JSON.parse(stdout),
          phases,
        });
      } catch (error) {
        reject(new Error(`check output was not valid JSON: ${error.message}\n${stdout}`));
      }
    });
  });
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const cli = fileURLToPath(new URL('../bin/pg.mjs', import.meta.url));
  const cacheDir = join(args.root, '.graph', 'out');
  let cold = null;
  if (args.cold) {
    rmSync(cacheDir, { recursive: true, force: true });
    cold = await runCheck(cli, args);
  }
  const warm = [];
  for (let index = 0; index < args.runs; index++) warm.push(await runCheck(cli, args));
  const phaseNames = [...new Set(warm.flatMap((run) => Object.keys(run.phases)))].sort();
  const phaseMedians = Object.fromEntries(phaseNames.map((name) => [
    name,
    median(warm.map((run) => run.phases[name] ?? 0)),
  ]));
  const output = {
    root: args.root,
    base: args.base,
    plan: args.plan ?? null,
    step: args.step ? Number(args.step) : null,
    cacheDir,
    coldMs: cold?.ms ?? null,
    warmMs: warm.map((run) => Math.round(run.ms * 100) / 100),
    medianMs: Math.round(median(warm.map((run) => run.ms)) * 100) / 100,
    p90Ms: Math.round(percentile(warm.map((run) => run.ms), 0.9) * 100) / 100,
    phaseMedianMs: phaseMedians,
    exits: [...(cold ? [cold] : []), ...warm].map((run) => run.exitCode),
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  return output.exits.some((code) => code === 2) ? 2 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
