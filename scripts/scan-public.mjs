#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { resolve, dirname, join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootArg = process.argv[2];
const repoArg = process.argv.indexOf('--repo');
const repo = resolve(repoArg >= 0 ? process.argv[repoArg + 1] : process.cwd());
if (!rootArg) {
  process.stderr.write('usage: scan-public.mjs <terms.json> [--repo DIR]\n');
  process.exit(2);
}
const termsPath = existsSync(resolve(repo, rootArg))
  ? resolve(repo, rootArg)
  : resolve(process.cwd(), rootArg);
const policy = JSON.parse(readFileSync(termsPath, 'utf8'));
const allow = new Map((policy.allow ?? []).map((item) => [item.term ?? item, new Set(item.paths ?? [])]));
const files = spawnSync('git', ['-C', repo, 'ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  .stdout.split(/\r?\n/).filter(Boolean);
const hits = [];
const secretPatterns = [
  /-----BEGIN [A-Z ]+ PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  new RegExp(`\\b(?:ghp_${''}|github_${'pat_'})[A-Za-z0-9_]+`),
  /\bpassword\s*[:=]\s*\S{6,}/i,
  new RegExp(`\\b(?:Server|Host|Data Source)=[^;\\n]+Pass${'word='}[^;\\n]+`, 'i'),
];
const termEntries = (policy.terms ?? []).map((term) => ({ text: term, regex: new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }));
for (const file of files) {
  const full = join(repo, file);
  if (!existsSync(full) || file === relative(repo, termsPath).replaceAll('\\', '/')) continue;
  const text = readFileSync(full, 'utf8');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const { text: term, regex } of termEntries) {
      if (regex.test(lines[i]) && !(allow.get(term)?.has(file))) hits.push(`${file}:${i + 1} ${term}`);
    }
    if (secretPatterns.some((pattern) => pattern.test(lines[i]))) hits.push(`${file}:${i + 1} secret-shape`);
  }
  for (const match of text.matchAll(/(?:import\s*\(\s*|(?:import|export)\s+(?:[^'"]+\s+from\s+)?)['"]([^'"]+)['"]/g)) {
    if (!match[1].startsWith('.')) continue;
    const target = resolve(dirname(full), match[1]);
    if (!(target === repo || target.startsWith(`${repo}\\`) || target.startsWith(`${repo}/`))) hits.push(`${file}:1 import-outside-repo`);
  }
}
if (hits.length) {
  process.stdout.write(`${hits.join('\n')}\n`);
  process.exit(1);
}
process.stdout.write(`scan: ${files.length} files, 0 hits\n`);
