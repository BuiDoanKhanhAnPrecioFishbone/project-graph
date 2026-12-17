import { extname } from 'node:path';
import { matchesGlob } from './config.mjs';

const overlaps = (a, b) => a[0] <= b[1] && b[0] <= a[1];
const covered = (line, ranges) => ranges.some((r) => line >= r[0] && line <= r[1]);
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function classifySymbols(symbols, files) {
  const result = [];
  for (const symbol of symbols) {
    const file = files.get(symbol.filePath);
    if (!file) continue;
    const bounds = [Number(symbol.startLine), Number(symbol.endLine)];
    const allAdded = file.newFile || (bounds[0] <= bounds[1] && Array.from(
      { length: bounds[1] - bounds[0] + 1 }, (_, i) => bounds[0] + i,
    ).every((line) => covered(line, file.added)));
    const changed = file.added.some((r) => overlaps(r, bounds)) || file.deleted.some((r) => overlaps(r, bounds));
    if (!changed && !allAdded) continue;
    if (!allAdded && (symbol.kind === 'Class' || symbol.kind === 'Interface')) {
      const members = symbols
        .filter((member) => member.filePath === symbol.filePath && member.className === symbol.name)
        .map((member) => {
          const attributes = member.attrs ? String(member.attrs).split(/\r?\n/).length : 0;
          return [Number(member.startLine) - attributes, Number(member.endLine)];
        });
      const changedOutsideMember = [...file.added, ...file.deleted].some((range) => {
        const from = Math.max(bounds[0], range[0]);
        const to = Math.min(bounds[1], range[1]);
        for (let line = from; line <= to; line++) {
          if (!members.some((member) => covered(line, [member]))) return true;
        }
        return false;
      });
      if (!changedOutsideMember) continue;
    }
    result.push({ ...symbol, change: allAdded ? 'added' : 'modified' });
  }
  return result;
}

function sourceLine(source, line) {
  return (source ?? '').split(/\r?\n/)[line - 1] ?? '';
}

export function symbolAnchor(symbol) {
  if (symbol.kind === 'Route') {
    const method = String(symbol.method ?? 'GET').toUpperCase();
    return String(symbol.name).toUpperCase().startsWith(`${method} `)
      ? symbol.name
      : `${method} ${symbol.name}`;
  }
  if (symbol.kind === 'Page') return `${symbol.filePath}#Page`;
  const name = symbol.className ? `${symbol.className}.${symbol.name}` : symbol.name;
  return `${symbol.filePath}#${name}`;
}

export function surfaceNode(symbol, sources = new Map(), config = {}) {
  const path = symbol.filePath.replaceAll('\\', '/');
  if (matchesGlob(path, config.testGlobs ?? [])) return { ...symbol, surface: false, anchor: symbolAnchor(symbol) };
  if (matchesGlob(path, config.pageGlobs ?? [])) {
    return { ...symbol, kind: 'Page', surface: true, anchor: `${path}#Page` };
  }
  if (symbol.kind === 'Route' && !symbol.method) {
    const methods = [...(sources.get(path) ?? '').matchAll(/export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\b/g)]
      .map((match) => match[1]);
    if (methods.length) symbol = { ...symbol, method: methods[0] };
  }
  const line = sourceLine(sources.get(path), Number(symbol.startLine));
  const extension = extname(path);
  const exported = symbol.cjsExported === true || /^\s*export\b/.test(line) ||
    new RegExp(`\\bexport\\s*\\{[^}]*\\b${escapeRegex(symbol.name)}\\b`).test(sources.get(path) ?? '');
  const publicMember = extension === '.cs' && /^\s*public\b/.test(line);
  const surface = ['Route', 'Class', 'Interface'].includes(symbol.kind) ||
    ((symbol.kind === 'Function' || symbol.kind === 'Method') && (exported || publicMember));
  return { ...symbol, surface, anchor: symbolAnchor(symbol) };
}
