import { functionAnchor } from './index.mjs';
import { matchesGlob } from '../../core/config.mjs';

export function generateCandidates({ symbols, config }) {
  const targets = symbols
    .filter((symbol) => symbol.filePath && symbol.kind !== 'TestCase')
    .filter((symbol) => symbol.filePath.toLowerCase().endsWith('.cs') ? symbol.kind === 'Class' : true)
    .filter((symbol) => !matchesGlob(symbol.filePath, config.testGlobs ?? []))
    .filter((symbol) => !matchesGlob(symbol.filePath, config.exclude ?? []))
    .filter((symbol) => symbol.isExported || ['Class', 'Interface', 'Route'].includes(symbol.kind))
    .sort((left, right) => functionAnchor(left).localeCompare(functionAnchor(right)));
  return targets.map((target, index) => {
    const name = `pgProbeNewSurface${index ? index + 1 : ''}`;
    const csharp = target.filePath.toLowerCase().endsWith('.cs');
    return {
    name: 'new-surface',
    editSource: csharp ? [
      'async edit(root, kit) {',
      `  const path = join(root, ${JSON.stringify(target.filePath)});`,
      '  const raw = await kit.read(path);',
      `  await kit.write(path, kit.addPublicMethod(raw, ${JSON.stringify(target.name)}, ${JSON.stringify(name)}));`,
      '}',
    ].join('\n') : [
      'async edit(root, kit) {',
      `  const path = join(root, ${JSON.stringify(target.filePath)});`,
      '  const raw = await kit.read(path);',
      `  await kit.write(path, \`${'${raw}'}\\nexport function ${name}() { return null; }\\n\`);`,
      '}',
    ].join('\n'),
    command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
    expect: [csharp ? `${target.filePath}#${target.className ?? target.name}.${name}` : `${target.filePath}#${name}`],
    exit: 0,
    target: target.filePath,
    filePath: target.filePath,
    targetName: target.name,
    className: csharp ? (target.className ?? target.name) : null,
    kind: target.kind,
    editKind: csharp ? 'csharp-surface' : 'new-surface',
  };
  });
}

export function generate(context) {
  const candidate = generateCandidates(context)[0];
  return candidate ?? { reason: 'no source file with surface found' };
}
