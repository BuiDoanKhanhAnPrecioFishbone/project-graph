import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeNewlines } from './lex.mjs';

export const CACHE_SCHEMA = 3;

const cachePath = (root) => join(root, '.graph', 'out', 'index-cache.json');

export function contentHash(raw) {
  return createHash('sha1').update(normalizeNewlines(raw)).digest('hex');
}

function emptyCache(plugins) {
  return { schema: CACHE_SCHEMA, plugins: Object.fromEntries(plugins.map((plugin) => [plugin.id, plugin.version ?? '1'])), tokens: [], files: {} };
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
    if (mode === 'symbols') return { symbols, metadata: facts.metadata };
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
      ? { enclosing: item[0], name: item[1], receiver: item[2], receiverType: item[3], line: item[4], receiverVia: item[5] } : item),
  };
}

function compactFacts(facts, tokenId) {
  return {
    symbols: gzipSync(JSON.stringify(facts.symbols ?? [])).toString('base64'),
    imports: gzipSync(JSON.stringify((facts.imports ?? []).map((item) => [item.imported, item.local, item.from, item.line]))).toString('base64'),
    callSites: gzipSync(JSON.stringify((facts.callSites ?? []).map((item) => [item.enclosing, item.name, item.receiver ?? null, item.receiverType ?? null, item.line, item.receiverVia ?? null]))).toString('base64'),
    metadata: facts.metadata,
  };
}

// Parsed cache files, kept for the life of the process and reused while the file's size and mtime are unchanged. A
// check calls the index many times (the twin, duplicate and graph phases each read it); each call used to parse and
// rewrite the whole cache.
const parsedCache = new Map();

function fileStamp(path) {
  try {
    const stat = statSync(path);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

function loadCacheFile(path) {
  const stamp = fileStamp(path);
  const known = parsedCache.get(path);
  if (stamp !== null && known?.stamp === stamp) return known.value;
  const value = JSON.parse(readFileSync(path, 'utf8'));
  if (stamp !== null) parsedCache.set(path, { stamp, value });
  return value;
}

export function readIndexCache(root, plugins) {
  const path = cachePath(root);
  if (!existsSync(path)) return emptyCache(plugins);
  try {
    const parsed = loadCacheFile(path);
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
  const stamp = fileStamp(path);
  if (stamp !== null) parsedCache.set(path, { stamp, value: cache });
}

export function indexFiles({ root, files, plugins, read, sanitizeFn, mode = 'all' }) {
  const cache = readIndexCache(root, plugins);
  const next = emptyCache(plugins);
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
  // Nothing changed when every file came from the cache and the cache lists the same files: skip the rewrite.
  const unchanged = parsed === 0 && Object.keys(cache.files).length > 0 &&
    Object.keys(next.files).length === Object.keys(cache.files).length && (cache.tokens ?? []).length === 0;
  if (!unchanged) writeIndexCache(root, next);
  return { facts, stats: { files: files.length, parsed, cached } };
}

export function cacheSummary(root, files, plugins, read) {
  const path = cachePath(root);
  if (!existsSync(path)) return null;
  try {
    const cache = readIndexCache(root, plugins);
    if (!cache.files || Object.keys(cache.files).length === 0) return null;
    let cached = 0;
    let parsed = 0;
    for (const rel of files) {
      const plugin = plugins.find((item) => item.extensions.includes(rel.slice(rel.lastIndexOf('.'))));
      const entry = cache.files[rel];
      const raw = read ? read(rel) : readFileSync(join(root, ...rel.split('/')), 'utf8');
      if (plugin && entry?.plugin === plugin.id && entry.hash === contentHash(raw) && entry.facts) cached++;
      else parsed++;
    }
    return { files: files.length, parsed, cached };
  } catch {
    return null;
  }
}

export { cachePath };
