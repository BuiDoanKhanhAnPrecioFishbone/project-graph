import { functionAnchor, editFunctionSource, sourceSymbols } from './index.mjs';

export function generate({ symbols, twins, config }) {
  for (const group of twins?.groups ?? []) {
    const target = (group.members ?? [])
      .map((anchor) => symbols.find((symbol) => functionAnchor(symbol) === anchor))
      .find((symbol) => symbol && sourceSymbols([symbol], config).length);
    if (!target) continue;
    return {
      name: 'twin',
      editSource: editFunctionSource(target, 'pg probe twin'),
      command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
      expect: [`twin ${group.id}`],
      exit: 1,
      target: functionAnchor(target),
      twin: group.id,
      filePath: target.filePath,
      targetName: target.name,
      kind: target.kind,
    };
  }
  return { reason: 'twins.json has no resolvable member group' };
}
