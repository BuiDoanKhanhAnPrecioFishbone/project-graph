import { functionAnchor, editFunctionSource, sourceSymbols } from './index.mjs';

export function generateCandidates({ symbols, graph, config }) {
  const byAnchor = new Map(symbols.map((symbol) => [functionAnchor(symbol), symbol]));
  return (graph.edges ?? [])
    .filter((edge) => edge.kind === 'HANDLES')
    .map((edge) => ({ edge, target: byAnchor.get(edge.to) }))
    .filter((item) => item.target && sourceSymbols([item.target], config).length)
    .sort((left, right) => `${left.edge.from}|${left.edge.to}`.localeCompare(`${right.edge.from}|${right.edge.to}`))
    .map(({ edge, target }) => {
    const nonRouteCallers = (graph.edges ?? []).filter((candidate) =>
      candidate.kind === 'CALLS' && candidate.to === edge.to && !/^[A-Za-z]+\s/.test(candidate.from));
    const hasNonRouteCaller = nonRouteCallers.length > 0;
    return {
    name: 'route',
    editSource: editFunctionSource(target, 'pg probe route'),
    command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
    expect: [edge.from, edge.to],
    ...(hasNonRouteCaller ? { name: 'route (non-route caller)', exit: 1 } : {
      notExpect: [`caller not reviewed: ${edge.from}`],
      exit: 0,
    }),
    target: edge.to,
    route: edge.from,
    filePath: target.filePath,
    targetName: target.name,
    kind: target.kind,
  };
  });
}

export function generate(context) {
  const candidate = generateCandidates(context)[0];
  return candidate ?? { reason: 'no route handler edge found' };
}
