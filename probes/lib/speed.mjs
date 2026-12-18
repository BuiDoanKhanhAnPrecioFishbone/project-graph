import { functionAnchor, editFunctionSource, sourceSymbols } from './index.mjs';

export function generate({ symbols, graph, config }) {
  const callers = new Map();
  for (const edge of graph.edges ?? []) {
    if (edge.kind !== 'CALLS') continue;
    callers.set(edge.to, (callers.get(edge.to) ?? 0) + 1);
  }
  const target = sourceSymbols(symbols, config)
    .map((symbol) => ({ symbol, count: callers.get(functionAnchor(symbol)) ?? 0 }))
    .sort((left, right) => right.count - left.count || functionAnchor(left.symbol).localeCompare(functionAnchor(right.symbol)))
    .find(({ symbol }) => symbol.filePath);
  if (!target) return { reason: 'no source function found' };
  return {
    name: 'speed',
    editSource: editFunctionSource(target.symbol, 'pg probe speed'),
    command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
    expect: [functionAnchor(target.symbol)],
    exit: 1,
    maxSeconds: 20,
    target: functionAnchor(target.symbol),
    filePath: target.symbol.filePath,
    targetName: target.symbol.name,
    kind: target.symbol.kind,
  };
}
