import { functionAnchor, editFunctionSource, sourceSymbols } from './index.mjs';

export function generateCandidates({ symbols, twins, config }) {
  const candidates = [];
  for (const group of twins?.groups ?? []) {
    const target = (group.members ?? [])
      .map((anchor) => symbols.find((symbol) => functionAnchor(symbol) === anchor))
      .find((symbol) => symbol && sourceSymbols([symbol], config).length);
    if (!target) continue;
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
  return candidates;
}

export function generate(context) {
  const candidate = generateCandidates(context)[0];
  return candidate ?? { reason: 'twins.json has no resolvable member group' };
}
