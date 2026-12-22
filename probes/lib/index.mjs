import { extname } from 'node:path';
import { anchorOf } from '../../core/graph.mjs';
import { matchesGlob } from '../../core/config.mjs';

export function sourceSymbols(symbols, config) {
  return symbols
    .filter((symbol) => symbol.kind === 'Function' || symbol.kind === 'Method')
    .filter((symbol) => symbol.filePath)
    .filter((symbol) => !matchesGlob(symbol.filePath, config.testGlobs ?? []))
    .filter((symbol) => !matchesGlob(symbol.filePath, config.exclude ?? []))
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

export function checkLimit(config) {
  return Number(config?.probe?.maxSeconds ?? config?.check?.maxSeconds ?? config?.maxSeconds ??
    config?.hook?.timeoutSeconds ?? 20);
}

export function predictedExit(target, graph, symbols) {
  const targetAnchor = functionAnchor(target);
  const byAnchor = new Map(symbols.map((symbol) => [functionAnchor(symbol), symbol]));
  const surfaceCaller = (anchor) => {
    if (/^[A-Za-z]+\s/.test(anchor)) return true;
    const symbol = byAnchor.get(anchor);
    return Boolean(symbol?.isExported || (symbol?.kind === 'Method' && symbol.mods?.includes('public')));
  };
  return (graph.edges ?? []).some((edge) =>
    edge.kind === 'CALLS' && edge.to === targetAnchor && surfaceCaller(edge.from)) ? 1 : 0;
}

export function csharpClass(raw, className) {
  const marker = new RegExp(`\\bclass\\s+${className}\\b`).exec(raw);
  if (!marker) return null;
  const open = raw.indexOf('{', marker.index);
  if (open < 0) return null;
  let depth = 0;
  for (let index = open; index < raw.length; index++) {
    if (raw[index] === '{') depth++;
    else if (raw[index] === '}' && --depth === 0) return { open, close: index };
  }
  return null;
}
