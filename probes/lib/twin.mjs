import { functionAnchor, editFunctionSource, sourceSymbols } from './index.mjs';

export function generateCandidates({ symbols, twins, config }) {
  const source = sourceSymbols(symbols, config);
  const byAnchor = new Map(source.map((symbol) => [functionAnchor(symbol), symbol]));
  const candidates = [];
  for (const group of twins?.groups ?? []) {
    const anchors = (group.members ?? []).filter((anchor) => byAnchor.has(anchor));
    if (Array.isArray(group.mirror) && group.mirror.length >= 2) {
      const [first, second] = group.mirror;
      for (const target of source
        .filter((symbol) => symbol.filePath.startsWith(first))
        .sort((left, right) => functionAnchor(left).localeCompare(functionAnchor(right)))) {
        const targetAnchor = functionAnchor(target);
        const counterpart = `${second}${target.filePath.slice(first.length)}#${targetAnchor.split('#').at(-1)}`;
        if (!byAnchor.has(counterpart)) continue;
        anchors.push(targetAnchor);
      }
    }
    for (const anchor of [...new Set(anchors)]) {
      const target = byAnchor.get(anchor);
      candidates.push({
        name: 'twin',
        editSource: editFunctionSource(target, 'pg probe twin'),
        command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
        expect: [`twin ${group.id}`],
        exit: group.policy === 'intentional-divergence' ? 0 : 1,
        target: functionAnchor(target),
        twin: group.id,
        filePath: target.filePath,
        targetName: target.name,
        kind: target.kind,
      });
    }
  }
  return candidates;
}

export function generate(context) {
  const candidate = generateCandidates(context)[0];
  return candidate ?? { reason: 'twins.json has no resolvable member group' };
}
