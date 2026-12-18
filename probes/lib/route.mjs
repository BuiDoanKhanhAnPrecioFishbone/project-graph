import { functionAnchor, editFunctionSource, sourceSymbols } from './index.mjs';

export function generate({ symbols, graph, config }) {
  const byAnchor = new Map(symbols.map((symbol) => [functionAnchor(symbol), symbol]));
  const selected = (graph.edges ?? [])
    .filter((edge) => edge.kind === 'HANDLES')
    .map((edge) => ({ edge, target: byAnchor.get(edge.to) }))
    .filter((item) => item.target && sourceSymbols([item.target], config).length)
    .sort((left, right) => `${left.edge.from}|${left.edge.to}`.localeCompare(`${right.edge.from}|${right.edge.to}`))[0];
  if (!selected) return { reason: 'no route handler edge found' };
  return {
    name: 'route',
    editSource: editFunctionSource(selected.target, 'pg probe route'),
    command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
    expect: [selected.edge.from, selected.edge.to],
    notExpect: [`caller not reviewed: ${selected.edge.from}`],
    exit: 1,
    target: selected.edge.to,
    route: selected.edge.from,
    filePath: selected.target.filePath,
    targetName: selected.target.name,
    kind: selected.target.kind,
  };
}
