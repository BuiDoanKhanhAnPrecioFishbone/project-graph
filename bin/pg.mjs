#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { main as checkMain } from '../core/check.mjs';
import { main as dupsMain } from '../core/dups-cli.mjs';
import { main as probeMain } from '../core/probe.mjs';
import { main as sampleMain } from '../core/sample.mjs';
import { main as callersMain } from '../core/callers.mjs';
import { planMain } from '../core/plan-cli.mjs';
import { captureMain } from '../core/capture.mjs';
import { hookMain } from '../core/hook.mjs';
import { main as viewMain } from '../core/view.mjs';
import { initMain } from '../core/init.mjs';
import { hubMain } from '../core/hub.mjs';

export function usage() {
  return [
    'Usage: pg <init|check|dups|callers|probe|sample|plan|capture|hook|view|hub|view-probe> [options]',
    '  pg init [--root DIR] [--dry-run] [--force]',
    '  pg check [--root DIR] [--base REF] [--plan ID] [--step N] [--json]',
    '  pg dups [--root DIR] [--top N] [--min-body X] [--include-twins]',
    '  pg probe [--root DIR] [--verbose] [--only P1,P3]',
    '  pg sample [--root DIR] [--seed N] [--n K] [--via KIND]',
    '  pg callers <anchor> [--depth N] [--root DIR] [--json]',
    '  pg view [--format html|md] [--full] [--plan ID] [--step N] [--base REF] [--root DIR] [--out FILE]',
    '  pg hub <register|list|forget|promote|solutions|stats> [options]',
  ].join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (command === 'init') return initMain(args);
  if (command === 'check') return checkMain(args);
  if (command === 'dups') return dupsMain(args);
  if (command === 'probe') return probeMain(args);
  if (command === 'sample') return sampleMain(args);
  if (command === 'callers') return callersMain(args);
  if (command === 'plan') return planMain(args);
  if (command === 'capture') return captureMain(args);
  if (command === 'hook') return hookMain(args);
  if (command === 'view') return viewMain(args);
  if (command === 'hub') return hubMain(args);
  if (command === 'view-probe') {
    const rootIndex = args.indexOf('--root');
    const root = rootIndex >= 0 ? args[rootIndex + 1] : process.cwd();
    const probe = await import(pathToFileURL(join(root, '.graph', 'view-probe.mjs')).href);
    return probe.main({ root });
  }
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
