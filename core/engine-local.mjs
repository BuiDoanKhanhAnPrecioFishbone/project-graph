import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { extname, join, relative } from 'node:path';
import * as csharp from '../plugins/lang-csharp/index.mjs';
import * as typescript from '../plugins/lang-ts/index.mjs';
import { normalizeNewlines } from './lex.mjs';
import { matchesGlob } from './config.mjs';

const LANGUAGE_PLUGINS = [csharp, typescript];
const CODE_EXTENSIONS = [...new Set(LANGUAGE_PLUGINS.flatMap((plugin) => plugin.extensions))];

function read(root, rel) {
  return normalizeNewlines(readFileSync(join(root, ...rel.split('/')), 'utf8'));
}

function languageFor(rel) {
  return LANGUAGE_PLUGINS.find((plugin) => plugin.extensions.includes(extname(rel)));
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

export function createLocalEngine({ root = process.cwd(), config = {}, sanitizeFn: _sanitizeFn } = {}) {
  const cache = new Map();
  const get = (rel) => {
    if (!cache.has(rel)) {
      const plugin = languageFor(rel);
      if (!plugin) {
        cache.set(rel, []);
      } else {
        cache.set(rel, plugin.symbols(rel, read(root, rel), _sanitizeFn));
      }
    }
    return cache.get(rel);
  };
  return {
    async refresh() {
      return { ok: true, durationMs: 0, retried: false, output: '' };
    },
    async symbolsInFiles(files) {
      return files.flatMap((file) => {
        try { return get(file); } catch { return []; }
      });
    },
    async allSymbols({ tokens: wantedTokens = [] } = {}) {
      const files = gitFiles(root, config);
      if (!wantedTokens.length) return files.flatMap((file) => get(file));
      const needles = [...new Set(wantedTokens.filter((token) => token.length >= 3))];
      if (!needles.length) return files.flatMap((file) => get(file));
      const rawByFile = new Map(files.map((file) => [file, read(root, file)]));
      const counts = needles.map((needle) => ({
        needle,
        count: [...rawByFile.values()].filter((raw) => raw.includes(needle)).length,
      })).sort((a, b) => a.count - b.count);
      const needle = counts[0]?.needle;
      const candidates = files.filter((file) => rawByFile.get(file)?.includes(needle));
      return candidates.flatMap((file) => get(file));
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
      try { symbols = get(filePath); } catch { return { resolved: false }; }
      return { resolved: symbols.some((symbol) => {
        const full = symbol.className ? `${symbol.className}.${symbol.name}` : symbol.name;
        return full === name || symbol.name === name;
      }) };
    },
  };
}

export { routeMatches };
