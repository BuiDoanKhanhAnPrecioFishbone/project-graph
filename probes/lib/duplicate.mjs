import { functionAnchor, sourceSymbols } from './index.mjs';

export function generateCandidates({ symbols, config }) {
  return sourceSymbols(symbols, config)
    .filter((symbol) => (symbol.endLine ?? 0) - (symbol.startLine ?? 0) + 1 >= 6)
    .sort((left, right) => functionAnchor(left).localeCompare(functionAnchor(right)))
    .map((target) => {
      const copyName = `pgProbeCopy${target.name[0].toUpperCase()}${target.name.slice(1)}`;
      const method = target.kind === 'Method' && target.filePath.toLowerCase().endsWith('.cs');
      return {
    name: 'duplicate',
    editSource: method ? [
      'async edit(root, kit) {',
      `  const path = join(root, ${JSON.stringify(target.filePath)});`,
      '  const raw = await kit.read(path);',
      `  await kit.write(path, kit.copyMethod(raw, ${JSON.stringify(target.name)}, ${JSON.stringify(copyName)}, ${JSON.stringify(target.className)}));`,
      '}',
    ].join('\n') : [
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
    className: target.className,
    kind: target.kind,
    editKind: method ? 'csharp-copy' : 'function-copy',
  };
    });
}

export function generate(context) {
  const candidate = generateCandidates(context)[0];
  return candidate ?? { reason: 'no six-line source function found' };
}
