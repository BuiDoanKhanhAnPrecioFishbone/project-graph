import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, extname, join, relative } from 'node:path';
import { normalizeNewlines } from './lex.mjs';
import { matchesGlob } from './config.mjs';
import * as csharp from '../plugins/lang-csharp/index.mjs';
import * as typescript from '../plugins/lang-ts/index.mjs';
import { cacheSummary, indexFiles } from './index-cache.mjs';
import { baseFileContents } from './git-diff.mjs';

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
  // `git ls-files --cached` also lists a tracked file deleted from the working tree but not staged. Such a file is a
  // removed file (diffed as one, like a staged `git rm`), so it is not read here.
  return result.stdout.split(/\r?\n/).filter(Boolean)
    .filter((rel) => existsSync(join(root, ...rel.split('/'))))
    .filter((rel) => (config.codeExtensions ?? CODE_EXTENSIONS).includes(extname(rel)))
    .filter((rel) => !matchesGlob(rel, config.exclude ?? []))
    .sort();
}

function gitFunctionJsonFiles(root) {
  const result = spawnSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8', windowsHide: true,
  });
  if (result.status !== 0) return [];
  return result.stdout.split(/\r?\n/).filter(Boolean)
    .filter((rel) => existsSync(join(root, ...rel.split('/'))))
    .filter((rel) => basename(rel) === 'function.json')
    .sort();
}

function routeMatches(route, method, path) {
  if (!['any', '*', method.toLowerCase()].includes(String(route.method).toLowerCase())) return false;
  const actual = route.name.split('/').filter(Boolean);
  const planned = path.split('/').filter(Boolean);
  const matches = (actualIndex, plannedIndex) => {
    if (plannedIndex >= planned.length) return actualIndex >= actual.length;
    const plannedPart = planned[plannedIndex];
    if (plannedPart === '*') return true;
    const optional = plannedPart.endsWith('?') && plannedPart.length > 1;
    const token = optional ? plannedPart.slice(0, -1) : plannedPart;
    const parameter = (token.startsWith(':') && token.length > 1) ||
      (token.startsWith('{') && token.endsWith('}') && token.length > 2);
    if (actualIndex < actual.length) {
      const actualPart = actual[actualIndex];
      const actualParameter = (actualPart.startsWith(':') && actualPart.length > 1) ||
        (actualPart.startsWith('{') && actualPart.endsWith('}') && actualPart.length > 2);
      const matchesPart = actualPart === '*' || parameter || actualParameter ||
        actualPart.toLowerCase() === token.toLowerCase();
      if (matchesPart && matches(actualIndex + 1, plannedIndex + 1)) return true;
    }
    return optional && matches(actualIndex, plannedIndex + 1);
  };
  return matches(0, 0);
}

export function createLocalEngine({ root = process.cwd(), config = {}, plugins = DEFAULT_PLUGINS, sanitizeFn } = {}) {
  const facts = new Map();
  let indexMode = 'none';
  let indexStats = { files: 0, parsed: 0, cached: 0 };
  const get = (rel) => facts.get(rel)?.symbols ?? [];
  const allFiles = () => [...new Set([
    ...gitFiles(root, { ...config, codeExtensions: config.codeExtensions ?? plugins.flatMap((p) => p.extensions) }),
    ...gitFunctionJsonFiles(root),
  ])].sort();
  const index = async (files = allFiles(), mode = 'all') => {
    const functionJsonFiles = files.filter((file) => basename(file) === 'function.json');
    const codeFiles = files.filter((file) => basename(file) !== 'function.json');
    const indexed = indexFiles({
      root, files: codeFiles, plugins, read: (rel) => read(root, rel), sanitizeFn, mode,
    });
    facts.clear();
    for (const [rel, value] of indexed.facts) facts.set(rel, value);
    for (const rel of functionJsonFiles) {
      const raw = read(root, rel);
      facts.set(rel, typescript.functionJsonFacts(rel, raw, root));
    }
    indexStats = { ...indexed.stats, files: indexed.stats.files + functionJsonFiles.length, parsed: indexed.stats.parsed + functionJsonFiles.length };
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
      return cacheSummary(root, files, plugins, (rel) => read(root, rel)) ?? index(files);
    },
    get indexStats() { return indexStats; },
    get facts() { return facts; },
    async symbolsInFiles(files) {
      if (!files.every((file) => facts.has(file))) await index(files);
      return files.flatMap((file) => get(file));
    },
    // Symbols of the given code files as they were at a commit, parsed with the same plugins as the working tree. Read
    // straight from git and parsed in memory: the index cache is not touched. Files missing at that commit are skipped.
    async baseSymbols(files, base) {
      const contents = baseFileContents(root, base, files);
      const symbols = [];
      const sources = new Map();
      for (const [rel, raw] of contents) {
        if (raw == null) continue;
        const plugin = plugins.find((item) => item.extensions.includes(extname(rel)));
        if (!plugin) continue;
        const text = normalizeNewlines(raw);
        sources.set(rel, text);
        symbols.push(...plugin.symbols(rel, text, sanitizeFn));
      }
      return { symbols, sources };
    },
    // Every indexed function, for the duplicate scan and route anchors. Files in dup.exclude (generated code such as EF
    // migrations) and test files are not read at all: on the pilot migrations alone are more than half of the bytes.
    async allSymbols(options = {}) {
      // Test files are never duplicate candidates and hold no routes, so they are not read either.
      const skip = [...(config.dup?.exclude ?? []), ...(config.testGlobs ?? [])];
      if (options.duplicate || options.snapshot) {
        const files = allFiles();
        await index(files, 'all');
        return files.filter((rel) => !matchesGlob(rel, skip)).flatMap((file) => get(file));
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
          await index([filePath], 'symbols');
        }
        symbols = get(filePath);
      } catch { return { resolved: false }; }
      return { resolved: symbols.some((symbol) => {
        const full = symbol.className ? `${symbol.className}.${symbol.name}` : symbol.name;
        return full === name || symbol.name === name;
      }) || (facts.get(filePath)?.metadata?.nestedNames ?? []).includes(name) };
    },
    async projectGraph(options = {}) {
      if (!facts.size || indexMode !== 'all') await index(allFiles());
      const { buildProjectGraph } = await import('./graph.mjs');
      return buildProjectGraph([...facts.entries()].map(([filePath, value]) => ({ ...value, filePath })), { root, files: new Set(facts.keys()), testGlobs: config.testGlobs ?? [], ...options });
    },
  };
}

export { routeMatches };
