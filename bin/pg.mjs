#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import { main as checkMain } from '../core/check.mjs';
import { main as dupsMain } from '../core/dups-cli.mjs';
import { main as probeMain } from '../core/probe.mjs';

export function usage() {
  return [
    'Usage: pg <check|dups|probe> [options]',
    '  pg check [--root DIR] [--base REF] [--plan ID] [--step N] [--json]',
    '  pg dups [--root DIR] [--top N] [--min-body X]',
    '  pg probe [--root DIR] [--verbose] [--only P1,P3]',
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
  process.stderr.write(`Unknown command ${command}\n${usage()}\n`);
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
