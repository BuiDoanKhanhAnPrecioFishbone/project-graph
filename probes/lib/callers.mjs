import { functionAnchor, editFunctionSource, sourceSymbols } from './index.mjs';

export function generate({ symbols, graph, config }) {
  const byAnchor = new Map(symbols.map((symbol) => [functionAnchor(symbol), symbol]));
  const candidates = (graph.edges ?? [])
    .filter((edge) => edge.kind === 'CALLS' && edge.from.split('#')[0] !== edge.to.split('#')[0])
    .map((edge) => ({ edge, target: byAnchor.get(edge.to) }))
    .filter((item) => item.target)
    .sort((left, right) => `${left.edge.to}|${left.edge.from}`.localeCompare(`${right.edge.to}|${right.edge.from}`));
  const selected = candidates.find(({ target }) => sourceSymbols([target], config).length);
  if (!selected) return { reason: 'no cross-file caller edge found' };
  return {
    name: 'callers',
    editSource: editFunctionSource(selected.target, 'pg probe callers'),
    command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
    expect: [selected.edge.from, selected.edge.to],
    exit: 1,
    target: selected.edge.to,
    caller: selected.edge.from,
    filePath: selected.target.filePath,
    targetName: selected.target.name,
    kind: selected.target.kind,
  };
}
