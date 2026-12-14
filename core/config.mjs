import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_CONFIG = {
  engine: 'local',
  codeExtensions: ['.cs', '.ts', '.tsx', '.js', '.mjs'],
  exclude: ['.graph/**', 'docs/**', '**/*.md', '**/node_modules/**'],
  pageGlobs: ['**/app/**/page.tsx'],
  testGlobs: ['**/tests/**', '**/*.test.*', '**/test/**'],
};

export function readGraphConfig(root) {
  const path = join(root, '.graph', 'graph.json');
  if (!existsSync(path)) throw new Error(`Missing graph configuration: ${path}`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function readJsonIfPresent(path, fallback) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback;
}

export function globToRegExp(glob) {
  let pattern = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          pattern += '(?:.*/)?';
          i += 2;
        } else {
          pattern += '.*';
          i++;
        }
      } else {
        pattern += '[^/]*';
      }
    } else if (c === '?') pattern += '[^/]';
    else pattern += /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(`^${pattern}$`);
}

export function matchesGlob(path, globs = []) {
  const normalized = path.replaceAll('\\', '/');
  return globs.some((glob) => globToRegExp(glob).test(normalized));
}

export function isExcluded(path, config) {
  return matchesGlob(path, config.exclude);
}
