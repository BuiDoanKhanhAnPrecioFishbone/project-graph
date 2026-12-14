import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeNewlines } from './lex.mjs';

export const CACHE_SCHEMA = 1;

const cachePath = (root) => join(root, '.graph', 'out', 'index-cache.json');

export function contentHash(raw) {
  return createHash('sha1').update(normalizeNewlines(raw)).digest('hex');
}

function emptyCache(plugins) {
  return { schema: CACHE_SCHEMA, plugins: Object.fromEntries(plugins.map((plugin) => [plugin.id, plugin.version ?? '1'])), files: {} };
}

function expandFacts(facts) {
  if (!facts) return facts;
  return {
    ...facts,
    symbols: (facts.symbols ?? []).map((symbol) => ({
      ...symbol,
      bodyTokens: typeof symbol.bodyTokens === 'string' ? symbol.bodyTokens.split('\u0000').filter(Boolean) : symbol.bodyTokens,
    })),
    imports: (facts.imports ?? []).map((item) => Array.isArray(item)
      ? { imported: item[0], local: item[1], from: item[2], line: item[3] } : item),
    callSites: (facts.callSites ?? []).map((item) => Array.isArray(item)
      ? { enclosing: item[0], name: item[1], receiver: item[2], receiverType: item[3], line: item[4] } : item),
  };
}

function compactFacts(facts) {
  return {
    ...facts,
    symbols: (facts.symbols ?? []).map((symbol) => ({
      ...symbol,
      bodyTokens: Array.isArray(symbol.bodyTokens) ? symbol.bodyTokens.join('\u0000') : symbol.bodyTokens,
    })),
    imports: (facts.imports ?? []).map((item) => [item.imported, item.local, item.from, item.line]),
    callSites: (facts.callSites ?? []).map((item) => [item.enclosing, item.name, item.receiver ?? null, item.receiverType ?? null, item.line]),
  };
}

export function readIndexCache(root, plugins) {
  const path = cachePath(root);
  if (!existsSync(path)) return emptyCache(plugins);
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    const expected = Object.fromEntries(plugins.map((plugin) => [plugin.id, plugin.version ?? '1']));
    if (parsed.schema !== CACHE_SCHEMA || JSON.stringify(parsed.plugins ?? {}) !== JSON.stringify(expected) ||
      !parsed.files || typeof parsed.files !== 'object') return emptyCache(plugins);
    return parsed;
  } catch {
    return emptyCache(plugins);
  }
}

export function writeIndexCache(root, cache) {
  const path = cachePath(root);
  mkdirSync(join(root, '.graph', 'out'), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(cache, null, 2)}\n`);
  renameSync(temp, path);
}

export function indexFiles({ root, files, plugins, read, sanitizeFn }) {
  const cache = readIndexCache(root, plugins);
  const next = emptyCache(plugins);
  const facts = new Map();
  let parsed = 0;
  let cached = 0;
  for (const rel of files) {
    const plugin = plugins.find((item) => item.extensions.includes(rel.slice(rel.lastIndexOf('.'))));
    if (!plugin) continue;
    const raw = read(rel);
    const hash = contentHash(raw);
    const previous = cache.files[rel];
    if (previous?.hash === hash && previous.plugin === plugin.id && previous.facts) {
      facts.set(rel, expandFacts(previous.facts));
      next.files[rel] = previous;
      cached++;
      continue;
    }
    const parsedFacts = typeof plugin.facts === 'function'
      ? plugin.facts(rel, raw, sanitizeFn)
      : { symbols: plugin.symbols(rel, raw, sanitizeFn), imports: [], callSites: [] };
    const entry = { hash, plugin: plugin.id, facts: compactFacts(parsedFacts) };
    next.files[rel] = entry;
    facts.set(rel, parsedFacts);
    parsed++;
  }

  writeIndexCache(root, next);
  return { facts, stats: { files: files.length, parsed, cached } };
}

export function cacheSummary(root, files, plugins) {
  const path = cachePath(root);
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, 'utf8');
    if (!raw.startsWith(`{\n  "schema": ${CACHE_SCHEMA}`)) return null;
    for (const plugin of plugins) {
      if (!raw.includes(`"${plugin.id}": "${plugin.version ?? '1'}"`)) return null;
    }
    const cached = (raw.match(/"hash"\s*:/g) ?? []).length;
    return cached === files.length ? { files: files.length, parsed: 0, cached } : null;
  } catch {
    return null;
  }
}

export { cachePath };
