import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { extname, join, relative } from 'node:path';
import { normalizeNewlines } from './lex.mjs';
import { matchesGlob } from './config.mjs';
import * as csharp from '../plugins/lang-csharp/index.mjs';
import * as typescript from '../plugins/lang-ts/index.mjs';
import { cacheSummary, indexFiles, readDuplicateSymbols } from './index-cache.mjs';

const DEFAULT_PLUGINS = [csharp, typescript];
const CODE_EXTENSIONS = [...new Set(DEFAULT_PLUGINS.flatMap((plugin) => plugin.extensions))];

function read(root, rel) {
  return normalizeNewlines(readFileSync(join(root, ...rel.split('/')), 'utf8'));
}

function walkNonRepository(root, dir, out, config) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const rel = relative(root, abs).split('\\').join('/');
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && !matchesGlob(rel, config.exclude ?? [])) walkNonRepository(root, abs, out, config);
    } else if ((config.codeExtensions ?? CODE_EXTENSIONS).includes(extname(entry.name)) &&
      !matchesGlob(rel, config.exclude ?? [])) out.push(rel);
  }
  return out;
}

function gitFiles(root, config) {
  const result = spawnSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8', windowsHide: true,
  });
  if (result.status !== 0) return walkNonRepository(root, root, [], config).sort();
  return result.stdout.split(/\r?\n/).filter(Boolean)
    .filter((rel) => (config.codeExtensions ?? CODE_EXTENSIONS).includes(extname(rel)))
    .filter((rel) => !matchesGlob(rel, config.exclude ?? []))
    .sort();
}

function routeMatches(route, method, path) {
  if (route.method.toLowerCase() !== method.toLowerCase()) return false;
  const actual = route.name.split('/').filter(Boolean);
  const planned = path.split('/').filter(Boolean);
  return actual.length === planned.length &&
    actual.every((part, index) => part.startsWith('{') || part.toLowerCase() === planned[index].toLowerCase());
}

export function createLocalEngine({ root = process.cwd(), config = {}, plugins = DEFAULT_PLUGINS, sanitizeFn } = {}) {
  const facts = new Map();
  let duplicateSymbols;
  let indexMode = 'none';
  let indexStats = { files: 0, parsed: 0, cached: 0 };
  const get = (rel) => facts.get(rel)?.symbols ?? [];
  const allFiles = () => gitFiles(root, { ...config, codeExtensions: config.codeExtensions ?? plugins.flatMap((p) => p.extensions) });
  const index = async (files = allFiles(), mode = 'all') => {
    const indexed = indexFiles({
      root, files, plugins, read: (rel) => read(root, rel), sanitizeFn, mode,
    });
    facts.clear();
    for (const [rel, value] of indexed.facts) facts.set(rel, value);
    indexStats = indexed.stats;
    indexMode = mode;
    return indexStats;
  };
  return {
    async refresh() {
      return { ok: true, durationMs: 0, retried: false, output: '' };
    },
    async index(files = allFiles(), mode = 'all') {
      return index(files, mode);
    },
    async cacheSummary() {
      const files = allFiles();
      return cacheSummary(root, files, plugins) ?? index(files);
    },
    get indexStats() { return indexStats; },
    get facts() { return facts; },
    async symbolsInFiles(files) {
      if (!files.every((file) => facts.has(file))) await index(files);
      return files.flatMap((file) => get(file));
    },
    // Every indexed function, for the duplicate scan and route anchors. Files in dup.exclude (generated code such as EF
    // migrations) and test files are not read at all: on the pilot migrations alone are more than half of the bytes.
    async allSymbols(options = {}) {
      // Test files are never duplicate candidates and hold no routes, so they are not read either.
      const skip = [...(config.dup?.exclude ?? []), ...(config.testGlobs ?? [])];
      if (options.duplicate || options.snapshot) {
        const cached = duplicateSymbols ?? (duplicateSymbols = readDuplicateSymbols(root, plugins));
        if (cached || options.snapshot) return (cached ?? []).filter((symbol) => !matchesGlob(symbol.filePath, skip));
      }
      const files = allFiles();
      if (files.some((file) => !facts.has(file)) || indexMode !== 'symbols') await index(files, 'symbols');
      return files.filter((rel) => !matchesGlob(rel, skip)).flatMap((file) => get(file));
    },
    async resolveAnchor(anchor) {
      const route = /^([A-Za-z]+)\s+(.+)$/.exec(anchor);
      if (route) {
        const symbols = await this.allSymbols();
        return { resolved: symbols.some((symbol) => symbol.kind === 'Route' && routeMatches(symbol, route[1], route[2])) };
      }
      const [filePath, name] = anchor.split('#');
      if (!filePath || !name) return { resolved: false };
      let symbols;
      try {
        if (!facts.has(filePath)) {
          const cached = duplicateSymbols ?? (duplicateSymbols = readDuplicateSymbols(root, plugins));
          if (cached?.some((symbol) => symbol.filePath === filePath &&
            (symbol.className ? `${symbol.className}.${symbol.name}` : symbol.name) === name)) {
            return { resolved: true };
          }
          await index([filePath]);
        }
        symbols = get(filePath);
      } catch { return { resolved: false }; }
      return { resolved: symbols.some((symbol) => {
        const full = symbol.className ? `${symbol.className}.${symbol.name}` : symbol.name;
        return full === name || symbol.name === name;
      }) };
    },
    async projectGraph(options = {}) {
      if (!facts.size || indexMode !== 'all') await index(allFiles());
      const { buildProjectGraph } = await import('./graph.mjs');
      return buildProjectGraph([...facts.entries()].map(([filePath, value]) => ({ ...value, filePath })), { root, files: new Set(facts.keys()), ...options });
    },
  };
}

export { routeMatches };
