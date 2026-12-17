#!/usr/bin/env node

import { readJsonIfPresent, readGraphConfig } from './config.mjs';
import { createLocalEngine } from './engine-local.mjs';
import { auditDuplicates } from './dups.mjs';
import { fileURLToPath } from 'node:url';

function parseArgs(argv) {
  const args = { top: 30, minBody: 0, includeTwins: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--top') args.top = Number(argv[++i]);
    else if (argv[i] === '--min-body') args.minBody = Number(argv[++i]);
    else if (argv[i] === '--include-twins') args.includeTwins = true;
    else if (argv[i] === '--root') args.root = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return args;
}

export async function runAudit(options = {}) {
  const root = options.root ?? process.cwd();
  const config = options.config ?? readGraphConfig(root);
  const engine = createLocalEngine({ root, config });
  const started = Date.now();
  const symbols = await engine.allSymbols();
  const twins = options.twins ?? readJsonIfPresent(`${root}/.graph/twins.json`, { groups: [], distinct: [] });
  const pairs = auditDuplicates(symbols, config, twins, options.minBody ?? 0, options.includeTwins === true);
  return {
    symbols: symbols.filter((symbol) => symbol.kind === 'Function' || symbol.kind === 'Method').length,
    pairs,
    hiddenTwinPairs: pairs.hiddenTwinPairs ?? 0,
    durationMs: Date.now() - started,
  };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const result = await runAudit(args);
  const shown = result.pairs.slice(0, args.top);
  process.stdout.write(`symbols: ${result.symbols}\n`);
  process.stdout.write(`compared pairs: ${result.pairs.length}\n`);
  process.stdout.write(`hidden twin pairs: ${result.hiddenTwinPairs}\n`);
  for (const pair of shown) {
    if (pair.shapeOnly) {
      process.stdout.write(`? dup ${pair.left} ~ ${pair.right} (same shape ${pair.shape.toFixed(2)}, names differ.)\n`);
      continue;
    }
    const marks = [
      pair.twin ? `twin ${pair.twin}` : '',
      pair.distinct ? 'distinct' : '',
      pair.name ? 'name' : '',
    ].filter(Boolean);
    process.stdout.write(`? dup ${pair.left} ~ ${pair.right} (body ${pair.body.toFixed(2)}${marks.length ? `, ${marks.join(', ')}` : ''})\n`);
  }
  process.stdout.write(`runtime: ${(result.durationMs / 1000).toFixed(1)} s\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
