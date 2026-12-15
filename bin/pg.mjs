#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { main as checkMain } from '../core/check.mjs';
import { main as dupsMain } from '../core/dups-cli.mjs';
import { main as probeMain } from '../core/probe.mjs';
import { main as sampleMain } from '../core/sample.mjs';
import { main as callersMain } from '../core/callers.mjs';
import { planMain } from '../core/plan-cli.mjs';
import { captureMain } from '../core/capture.mjs';
import { hookMain } from '../core/hook.mjs';

export function usage() {
  return [
    'Usage: pg <check|dups|callers|probe|sample|plan|capture|hook> [options]',
    '  pg check [--root DIR] [--base REF] [--plan ID] [--step N] [--json]',
    '  pg dups [--root DIR] [--top N] [--min-body X]',
    '  pg probe [--root DIR] [--verbose] [--only P1,P3]',
    '  pg sample [--root DIR] [--seed N] [--n K] [--via KIND]',
    '  pg callers <anchor> [--depth N] [--root DIR] [--json]',
  ].join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (command === 'check') return checkMain(args);
  if (command === 'dups') return dupsMain(args);
  if (command === 'probe') return probeMain(args);
  if (command === 'sample') return sampleMain(args);
  if (command === 'callers') return callersMain(args);
  if (command === 'plan') return planMain(args);
  if (command === 'capture') return captureMain(args);
  if (command === 'hook') return hookMain(args);
  process.stderr.write(`Unknown command ${command}\n${usage()}\n`);
  return 2;
}

// `npm link` runs this file through a symlink, so compare real paths: a plain string compare never matches there.
function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
