import { resolve } from 'node:path';
import { createLocalEngine } from './engine-local.mjs';
import { readGraphConfig } from './config.mjs';
import { anchorOf, buildProjectGraph } from './graph.mjs';

export function callersTree(graph, anchor, depth = 1, max = 3) {
  const result = [];
  let frontier = [anchor];
  const seen = new Set([anchor]);
  for (let level = 1; level <= Math.min(3, depth) && frontier.length; level++) {
    const next = [];
    for (const edge of graph.edges ?? []) {
      if (edge.kind !== 'CALLS' || !frontier.includes(edge.to) || seen.has(edge.from)) continue;
      seen.add(edge.from);
      result.push({ anchor: edge.from, status: edge.status, line: edge.line, depth: level });
      next.push(edge.from);
      if (result.length >= max) return result;
    }
    frontier = next;
  }
  return result;
}

export async function main(argv = process.argv.slice(2)) {
  const anchor = argv.find((arg) => !arg.startsWith('-'));
  if (!anchor) throw new Error('Usage: pg callers <anchor> [--depth N] [--root DIR] [--json]');
  const depthIndex = argv.indexOf('--depth');
  const depth = Math.min(3, depthIndex >= 0 ? Number(argv[depthIndex + 1]) : 1);
  const rootIndex = argv.indexOf('--root');
  const root = resolve(rootIndex >= 0 ? argv[rootIndex + 1] : process.cwd());
  const config = readGraphConfig(root);
  const engine = createLocalEngine({ root, config });
  await engine.index();
  const graph = await engine.projectGraph();
  const tree = callersTree(graph, anchor, depth);
  if (argv.includes('--json')) process.stdout.write(`${JSON.stringify({ anchor, depth, callers: tree }, null, 2)}\n`);
  else {
    process.stdout.write(`${anchor}\n`);
    for (const item of tree) process.stdout.write(`${'  '.repeat(item.depth)}<- ${item.anchor} [${item.status ?? 'exact'} line ${item.line ?? '?'}]\n`);
  }
  return 0;
}

export { anchorOf };
