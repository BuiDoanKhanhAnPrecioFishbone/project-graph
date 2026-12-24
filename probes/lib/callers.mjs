import { functionAnchor, editFunctionSource, sourceSymbols } from './index.mjs';
import { matchesGlob } from '../../core/config.mjs';

// A target with a caller outside testGlobs comes first. A target whose callers are all tests is the fallback, and
// its probe name says so.
export function generateCandidates({ symbols, graph, config }) {
  const byAnchor = new Map(symbols.map((symbol) => [functionAnchor(symbol), symbol]));
  const isTestCaller = (edge) => matchesGlob(edge.from.split('#')[0], config.testGlobs ?? []);
  const candidates = (graph.edges ?? [])
    .filter((edge) => edge.kind === 'CALLS' && edge.from.split('#')[0] !== edge.to.split('#')[0])
    .map((edge) => ({ edge, target: byAnchor.get(edge.to) }))
    .filter((item) => item.target)
    .sort((left, right) => Number(isTestCaller(left.edge)) - Number(isTestCaller(right.edge)) ||
      `${left.edge.to}|${left.edge.from}`.localeCompare(`${right.edge.to}|${right.edge.from}`));
  return candidates
    .filter(({ target }) => sourceSymbols([target], config).length)
    .map(({ edge, target }) => ({
    name: isTestCaller(edge) ? 'callers (test caller only)' : 'callers',
    editSource: editFunctionSource(target, 'pg probe callers'),
    command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
    expect: [edge.from, edge.to],
    exit: 1,
    target: edge.to,
    caller: edge.from,
    filePath: target.filePath,
    targetName: target.name,
    kind: target.kind,
  }));
}

export function generate(context) {
  const candidate = generateCandidates(context)[0];
  return candidate ?? { reason: 'no cross-file caller edge found' };
}
