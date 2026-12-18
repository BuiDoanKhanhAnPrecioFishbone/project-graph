import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { extname } from 'node:path';
import { isExcluded, matchesGlob } from './config.mjs';

const range = (start, count) => count ? [[start, start + count - 1]] : [];

export function parseUnifiedDiff(text, untracked = {}) {
  const files = new Map();
  let current = null;
  let oldLine = 0;
  let newLine = 0;
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      current = header[2] === '/dev/null' ? header[1] : header[2];
      files.set(current, { path: current, added: [], deleted: [], newFile: false, removed: false });
      continue;
    }
    if (!current) continue;
    const entry = files.get(current);
    if (line === 'new file mode 100644') entry.newFile = true;
    if (line === 'deleted file mode 100644') entry.removed = true;
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[3]);
      continue;
    }
    if (!line || line.startsWith('\\ No newline')) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      entry.added.push([newLine, newLine]);
      newLine++;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      entry.deleted.push([newLine, newLine]);
      oldLine++;
    } else if (line.startsWith(' ')) {
      oldLine++;
      newLine++;
    }
  }
  for (const [path, content] of Object.entries(untracked)) {
    const lines = content.split(/\r?\n/);
    const count = content.endsWith('\n') ? lines.length - 1 : lines.length;
    files.set(path, { path, added: count ? [[1, count]] : [], deleted: [], newFile: true, removed: false });
  }
  return {
    files,
    changedFiles: [...files.values()].filter((f) => !f.removed).map((f) => f.path),
    removedFiles: [...files.values()].filter((f) => f.removed).map((f) => f.path),
  };
}

function runGit(root, args) {
  const result = spawnSync('git', args, {
    cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`);
  return result.stdout;
}

export function collectDiff(root, base, config) {
  const raw = runGit(root, ['diff', '--unified=0', base, '--']);
  const untrackedPaths = runGit(root, ['ls-files', '--others', '--exclude-standard'])
    .split(/\r?\n/).filter(Boolean);
  const untracked = {};
  for (const path of untrackedPaths) {
    if (existsSync(`${root}/${path}`)) untracked[path] = readFileSync(`${root}/${path}`, 'utf8');
  }
  const parsed = parseUnifiedDiff(raw, untracked);
  const pluginFiles = (config.plugins ?? []).flatMap((plugin) => plugin.when ?? []);
  for (const [path, file] of [...parsed.files]) {
    const extension = extname(path);
    const pluginRelevant = pluginFiles.length > 0 && pluginFiles.some((pattern) => matchesGlob(path, [pattern]));
    if ((!config.codeExtensions.includes(extension) || isExcluded(path, config)) && !pluginRelevant) {
      parsed.files.delete(path);
    }
  }
  parsed.changedFiles = [...parsed.files.values()].filter((f) => !f.removed).map((f) => f.path);
  parsed.removedFiles = [...parsed.files.values()].filter((f) => f.removed).map((f) => f.path);
  return parsed;
}
