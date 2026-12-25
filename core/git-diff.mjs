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
      files.set(current, { path: current, added: [], deleted: [], deletedBase: [], newFile: false, removed: false });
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
      entry.deletedBase.push([oldLine, oldLine]);
      oldLine++;
    } else if (line.startsWith(' ')) {
      oldLine++;
      newLine++;
    }
  }
  for (const [path, content] of Object.entries(untracked)) {
    const lines = content.split(/\r?\n/);
    const count = content.endsWith('\n') ? lines.length - 1 : lines.length;
    files.set(path, { path, added: count ? [[1, count]] : [], deleted: [], deletedBase: [], newFile: true, removed: false });
  }
  return {
    files,
    changedFiles: [...files.values()].filter((f) => !f.removed).map((f) => f.path),
    removedFiles: [...files.values()].filter((f) => f.removed).map((f) => f.path),
  };
}

// One limit for every git read of a diff or a file list (check, view and audit go through it). Tests lower it with
// PG_GIT_MAX_BUFFER (bytes); nothing else sets it.
export const GIT_MAX_BUFFER = 1024 * 1024 * 1024;

export function gitMaxBuffer(env = process.env) {
  const value = Number(env.PG_GIT_MAX_BUFFER);
  return Number.isSafeInteger(value) && value > 0 ? value : GIT_MAX_BUFFER;
}

export function gitStdout(root, args) {
  const maxBuffer = gitMaxBuffer();
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer });
  if (result.error?.code === 'ENOBUFS') {
    throw new Error(`git ${args.join(' ')} output passed the ${maxBuffer}-byte limit (PG_GIT_MAX_BUFFER can raise it); the diff is too large for one read`);
  }
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`);
  return result.stdout;
}


// The content of each path at a commit, read in one `git cat-file --batch` call. A path that does not exist at that
// commit (new, renamed or unknown) maps to null.
export function baseFileContents(root, base, paths) {
  const contents = new Map();
  if (!paths.length) return contents;
  const input = paths.map((path) => `${base}:${path}\n`).join('');
  const result = spawnSync('git', ['cat-file', '--batch'], {
    cwd: root, input, windowsHide: true, maxBuffer: gitMaxBuffer(),
  });
  if (result.error || result.status !== 0) {
    for (const path of paths) contents.set(path, null);
    return contents;
  }
  const output = result.stdout;
  let position = 0;
  for (const path of paths) {
    const end = output.indexOf(0x0a, position);
    if (end < 0) { contents.set(path, null); continue; }
    const header = output.toString('utf8', position, end).split(' ');
    position = end + 1;
    if (header.length !== 3 || header[1] !== 'blob') { contents.set(path, null); continue; }
    const size = Number(header[2]);
    contents.set(path, output.toString('utf8', position, position + size));
    position += size + 1;
  }
  return contents;
}

export function collectDiff(root, base, config) {
  const raw = gitStdout(root, ['diff', '--unified=0', base, '--']);
  const untrackedPaths = gitStdout(root, ['ls-files', '--others', '--exclude-standard'])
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
