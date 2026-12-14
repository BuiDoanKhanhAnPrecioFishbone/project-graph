import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeNewlines } from './lex.mjs';

export const CACHE_SCHEMA = 1;

const cachePath = (root) => join(root, '.graph', 'out', 'index-cache.json');

export function contentHash(raw) {
  return createHash('sha1').update(normalizeNewlines(raw)).digest('hex');
}

function emptyCache(plugins) {
  return { schema: CACHE_SCHEMA, plugins: Object.fromEntries(plugins.map((plugin) => [plugin.id, plugin.version ?? '1'])), tokens: [], duplicateSymbols: null, files: {} };
}

function unpack(value) {
  try { return JSON.parse(gunzipSync(Buffer.from(value, 'base64')).toString('utf8')); } catch { return null; }
}

function expandFacts(facts, tokenTable = [], mode = 'all') {
  if (typeof facts === 'string') facts = unpack(facts);
  if (!facts) return null;
  if (typeof facts.symbols === 'string') {
    const symbols = unpack(facts.symbols);
    if (!symbols) return null;
    if (mode === 'symbols') return { symbols };
    const imports = unpack(facts.imports) ?? [];
    const callSites = unpack(facts.callSites) ?? [];
    facts = { ...facts, symbols, imports, callSites };
  }
  if (!facts) return facts;
  return {
    ...facts,
    symbols: (facts.symbols ?? []).map((symbol) => ({
      ...symbol,
      bodyTokens: typeof symbol.bodyTokens === 'string'
        ? symbol.bodyTokens.split('\u0000').filter(Boolean)
        : ((symbol.bodyTokens ?? []).every((token) => typeof token === 'number') && tokenTable.length
          ? symbol.bodyTokens.map((token) => tokenTable[token]).filter(Boolean)
          : symbol.bodyTokens),
    })),
    imports: (facts.imports ?? []).map((item) => Array.isArray(item)
      ? { imported: item[0], local: item[1], from: item[2], line: item[3] } : item),
    callSites: (facts.callSites ?? []).map((item) => Array.isArray(item)
      ? { enclosing: item[0], name: item[1], receiver: item[2], receiverType: item[3], line: item[4] } : item),
  };
}

function compactFacts(facts, tokenId) {
  return {
    symbols: gzipSync(JSON.stringify(facts.symbols ?? [])).toString('base64'),
    imports: gzipSync(JSON.stringify((facts.imports ?? []).map((item) => [item.imported, item.local, item.from, item.line]))).toString('base64'),
    callSites: gzipSync(JSON.stringify((facts.callSites ?? []).map((item) => [item.enclosing, item.name, item.receiver ?? null, item.receiverType ?? null, item.line]))).toString('base64'),
    metadata: facts.metadata,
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

export function indexFiles({ root, files, plugins, read, sanitizeFn, mode = 'all' }) {
  const cache = readIndexCache(root, plugins);
  const next = emptyCache(plugins);
  next.duplicateSymbols = cache.duplicateSymbols ?? null;
  const cachedFiles = Object.keys(cache.files);
  const fullIndex = mode === 'all' && (
    cachedFiles.length === 0 || (files.length === cachedFiles.length && files.every((file) => cache.files[file]))
  );
  if (!fullIndex) next.files = { ...cache.files };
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
      const expanded = expandFacts(previous.facts, cache.tokens, mode);
      if (expanded) {
        facts.set(rel, expanded);
        next.files[rel] = previous;
        cached++;
        continue;
      }
    }
    const parsedFacts = typeof plugin.facts === 'function'
      ? plugin.facts(rel, raw, sanitizeFn)
      : { symbols: plugin.symbols(rel, raw, sanitizeFn), imports: [], callSites: [] };
    const entry = { hash, plugin: plugin.id, facts: compactFacts(parsedFacts) };
    next.files[rel] = entry;
    facts.set(rel, parsedFacts);
    parsed++;
  }
  if (fullIndex && mode === 'all') {
    const all = [...facts.values()].flatMap((fact) => fact.symbols ?? []);
    next.duplicateSymbols = gzipSync(JSON.stringify(all)).toString('base64');
  }
  writeIndexCache(root, next);
  return { facts, stats: { files: files.length, parsed, cached } };
}

export function readDuplicateSymbols(root, plugins) {
  const cache = readIndexCache(root, plugins);
  if (!cache.duplicateSymbols) return null;
  try { return JSON.parse(gunzipSync(Buffer.from(cache.duplicateSymbols, 'base64')).toString('utf8')); } catch { return null; }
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
