import { functionAnchor, editFunctionSource, sourceSymbols, checkLimit, predictedExit } from './index.mjs';

export function generateCandidates({ symbols, graph, config }) {
  const callers = new Map();
  for (const edge of graph.edges ?? []) {
    if (edge.kind !== 'CALLS') continue;
    callers.set(edge.to, (callers.get(edge.to) ?? 0) + 1);
  }
  return sourceSymbols(symbols, config)
    .map((symbol) => ({ symbol, count: callers.get(functionAnchor(symbol)) ?? 0 }))
    .sort((left, right) => right.count - left.count || functionAnchor(left.symbol).localeCompare(functionAnchor(right.symbol)))
    .filter(({ symbol }) => symbol.filePath)
    .map(({ symbol }) => ({
    name: 'speed',
    editSource: editFunctionSource(symbol, 'pg probe speed'),
    command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
    expect: [functionAnchor(symbol)],
    exit: predictedExit(symbol, graph, symbols),
    maxSeconds: checkLimit(config),
    target: functionAnchor(symbol),
    filePath: symbol.filePath,
    targetName: symbol.name,
    kind: symbol.kind,
  }));
}

export function generate(context) {
  const candidate = generateCandidates(context)[0];
  return candidate ?? { reason: 'no source function found' };
}
