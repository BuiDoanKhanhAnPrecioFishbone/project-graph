import { extname } from 'node:path';
import { anchorOf } from '../../core/graph.mjs';

export function sourceSymbols(symbols, config) {
  return symbols
    .filter((symbol) => symbol.kind === 'Function' || symbol.kind === 'Method')
    .filter((symbol) => !config.testGlobs?.some((glob) => glob && symbol.filePath?.includes(glob.replaceAll('**/', '').replaceAll('*', ''))))
    .sort((left, right) => anchorOf(left).localeCompare(anchorOf(right)));
}

export function javascriptFunction(symbols, config) {
  return sourceSymbols(symbols, config)
    .filter((symbol) => extname(symbol.filePath ?? '').toLowerCase() !== '.cs')
    .find((symbol) => symbol.name && !symbol.name.startsWith('constructor'));
}

export function editFunctionSource(symbol, marker) {
  const method = symbol.kind === 'Method' ? 'insertInMethod' : 'insertInFunction';
  return [
    'async edit(root, kit) {',
    `  const path = join(root, ${JSON.stringify(symbol.filePath)});`,
    '  const raw = await kit.read(path);',
    `  await kit.write(path, kit.${method}(raw, ${JSON.stringify(symbol.name)}, ${JSON.stringify(`  // ${marker}\n`)}));`,
    '}',
  ].join('\n');
}

export function functionAnchor(symbol) {
  return anchorOf(symbol);
}
