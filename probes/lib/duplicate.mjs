import { functionAnchor, javascriptFunction } from './index.mjs';

export function generate({ symbols, config }) {
  const target = symbols
    .filter((symbol) => (symbol.endLine ?? 0) - (symbol.startLine ?? 0) + 1 >= 6)
    .sort((left, right) => functionAnchor(left).localeCompare(functionAnchor(right)))
    .find((symbol) => javascriptFunction([symbol], config));
  if (!target) return { reason: 'no six-line JavaScript function found' };
  const copyName = `pgProbeCopy${target.name[0].toUpperCase()}${target.name.slice(1)}`;
  return {
    name: 'duplicate',
    editSource: [
      'async edit(root, kit) {',
      `  const path = join(root, ${JSON.stringify(target.filePath)});`,
      '  const raw = await kit.read(path);',
      `  const copy = kit.copyFunction(raw, ${JSON.stringify(target.name)}, ${JSON.stringify(copyName)});`,
      '  await kit.write(path, `${raw}\\n${copy}\\n`);',
      '}',
    ].join('\n'),
    command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
    expect: ['dup ', functionAnchor(target)],
    exit: 1,
    target: functionAnchor(target),
    copyFunction: copyName,
    filePath: target.filePath,
    sourceName: target.name,
  };
}
