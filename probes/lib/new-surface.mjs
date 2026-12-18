import { functionAnchor } from './index.mjs';

export function generate({ symbols }) {
  const target = symbols
    .filter((symbol) => symbol.filePath && symbol.kind !== 'TestCase')
    .filter((symbol) => symbol.isExported || ['Class', 'Interface', 'Route'].includes(symbol.kind))
    .sort((left, right) => functionAnchor(left).localeCompare(functionAnchor(right)))[0];
  if (!target) return { reason: 'no source file with surface found' };
  const name = 'pgProbeNewSurface';
  return {
    name: 'new-surface',
    editSource: [
      'async edit(root, kit) {',
      `  const path = join(root, ${JSON.stringify(target.filePath)});`,
      '  const raw = await kit.read(path);',
      `  await kit.write(path, \`${'${raw}'}\\nexport function ${name}() { return null; }\\n\`);`,
      '}',
    ].join('\n'),
    command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
    expect: [`${target.filePath}#${name}`],
    exit: 0,
    target: target.filePath,
    filePath: target.filePath,
  };
}
