import { resolve } from 'node:path';
import { createLocalEngine } from './engine-local.mjs';
import { matchesGlob, readGraphConfig } from './config.mjs';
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
  const anchors = [];
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--anchor') {
      anchors.push(argv[++index]);
      continue;
    }
    else if (!argv[index].startsWith('-') && !['--depth', '--root', '--max'].includes(argv[index - 1])) anchors.push(argv[index]);
  }
  if (!anchors.length) throw new Error('Usage: pg callers <anchor> [--anchor <anchor>] [--depth N] [--max N] [--root DIR] [--json]');
  const depthIndex = argv.indexOf('--depth');
  const depth = Math.min(3, depthIndex >= 0 ? Number(argv[depthIndex + 1]) : 1);
  const maxIndex = argv.indexOf('--max');
  const max = maxIndex >= 0 ? Number(argv[maxIndex + 1]) : 3;
  const rootIndex = argv.indexOf('--root');
  const root = resolve(rootIndex >= 0 ? argv[rootIndex + 1] : process.cwd());
  const config = readGraphConfig(root);
  const engine = createLocalEngine({ root, config });
  await engine.index();
  const graph = await engine.projectGraph();
  const results = anchors.map((anchor) => {
    const tree = callersTree(graph, anchor, depth, Number.MAX_SAFE_INTEGER)
      .sort((left, right) => {
        const leftTest = matchesGlob(left.anchor.split('#', 1)[0], config.testGlobs ?? []);
        const rightTest = matchesGlob(right.anchor.split('#', 1)[0], config.testGlobs ?? []);
        return Number(leftTest) - Number(rightTest) || left.anchor.localeCompare(right.anchor);
      })
      .slice(0, max);
    return { anchor, callers: tree };
  });
  if (argv.includes('--json')) process.stdout.write(`${JSON.stringify({ anchors: results, depth }, null, 2)}\n`);
  else for (const result of results) {
    process.stdout.write(`${result.anchor}\n`);
    for (const item of result.callers) process.stdout.write(`${'  '.repeat(item.depth)}<- ${item.anchor} [${item.status ?? 'exact'} line ${item.line ?? '?'}]\n`);
  }
  return 0;
}

export { anchorOf };
