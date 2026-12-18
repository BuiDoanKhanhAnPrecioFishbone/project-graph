#!/usr/bin/env node

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG, matchesGlob, readJsonIfPresent } from './config.mjs';
import { auditDuplicates } from './dups.mjs';
import { createLocalEngine } from './engine-local.mjs';
import { registerProject } from './hub.mjs';
import { loadPresets } from './presets.mjs';
import { suggestProbes } from './probe-suggest.mjs';

const CODE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.cs'];
const OUTPUT_DIRECTORIES = new Set(['dist', 'out', 'build', '.next', 'coverage', 'public']);
const TEST_GLOBS = ['**/*.test.*', '**/*.spec.*', '**/tests/**', '**/test/**', '**/__tests__/**'];
const PACKAGE_STACKS = [
  ['react', 'react'],
  ['vite', 'vite'],
  ['next', 'next'],
  ['react-router-dom', 'react-router-dom'],
  ['@azure/functions', '@azure/functions'],
  ['express', 'express'],
  ['vitest', 'vitest'],
  ['jest', 'jest'],
  ['@playwright/test', '@playwright/test'],
];

function normalizePath(path) {
  return path.split('\\').join('/');
}

function walk(root, dir = root, files = [], directories = []) {
  if (!existsSync(dir)) return { files, directories };
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const absolute = join(dir, entry.name);
    const rel = normalizePath(relative(root, absolute));
    if (entry.isDirectory()) {
      directories.push(rel);
      walk(root, absolute, files, directories);
    } else {
      files.push(rel);
    }
  }
  return { files, directories };
}

function readRepositoryFiles(root) {
  const result = spawnSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) return null;
  return result.stdout.split(/\r?\n/).filter(Boolean).map(normalizePath);
}

function repositoryFiles(root, walked) {
  return readRepositoryFiles(root) ?? walked.files;
}

function packageFiles(root, walked) {
  return walked.files
    .filter((file) => file === 'package.json' || (file.endsWith('/package.json') && file.split('/').length - 1 <= 3))
    .map((file) => {
      const path = join(root, ...file.split('/'));
      const packageJson = JSON.parse(readFileSync(path, 'utf8'));
      return { path: file, packageJson };
    });
}

function addStack(stacks, id, evidence) {
  if (!stacks.has(id)) stacks.set(id, []);
  stacks.get(id).push(evidence);
}

function generatedDupExcludes(walked) {
  const generated = new Map();
  const add = (pattern, evidence) => {
    if (!generated.has(pattern)) generated.set(pattern, []);
    if (!generated.get(pattern).includes(evidence)) generated.get(pattern).push(evidence);
  };
  const generatedFileGlobs = ['**/*.g.cs', '**/*.generated.*', '**/*.Designer.cs'];
  for (const file of walked.files) {
    const fileName = file.slice(file.lastIndexOf('/') + 1);
    for (const glob of generatedFileGlobs) {
      if (matchesGlob(file, [glob])) add(glob, file);
    }
    if (fileName.match(/(?:\.Designer\.cs|ModelSnapshot\.cs)$/i)) {
      const migrations = file.split('/').slice(0, -1).map((part, index, parts) =>
        ({ part, path: parts.slice(0, index + 1).join('/') }))
        .find(({ part }) => part.toLowerCase() === 'migrations');
      if (migrations) add(`${migrations.path}/**`, file);
    }
  }
  return [...generated].map(([pattern, evidence]) => ({ pattern, evidence }));
}

export function detectStacks(root, { includeHub = true } = {}) {
  const walked = walk(root);
  const files = repositoryFiles(root, walked);
  const packages = packageFiles(root, walked);
  const stacks = new Map();
  let hasNodeTests = false;
  for (const { path, packageJson } of packages) {
    const dependencies = {
      ...(packageJson.dependencies ?? {}),
      ...(packageJson.devDependencies ?? {}),
      ...(packageJson.peerDependencies ?? {}),
      ...(packageJson.optionalDependencies ?? {}),
    };
    for (const [packageName, stackId] of PACKAGE_STACKS) {
      if (Object.prototype.hasOwnProperty.call(dependencies, packageName)) {
        addStack(stacks, stackId, `${packageName} from ${path}`);
      }
    }
    if (Object.values(packageJson.scripts ?? {}).some((script) => /\bnode\s+--test\b/.test(String(script)))) {
      hasNodeTests = true;
      addStack(stacks, 'node --test', `node --test from ${path}`);
    }
  }

  const solutionFiles = files.filter((file) => extname(file).toLowerCase() === '.sln');
  const projectFiles = files.filter((file) => extname(file).toLowerCase() === '.csproj');
  for (const file of solutionFiles) addStack(stacks, '.NET', `.NET from ${file}`);
  if (projectFiles.length && !stacks.has('.NET')) {
    addStack(stacks, '.NET', `.NET from ${projectFiles[0]}`);
  }

  const testProjectDirs = [];
  for (const file of projectFiles) {
    const source = readFileSync(join(root, ...file.split('/')), 'utf8');
    if (/\b(?:xunit|nunit|mstest)\b/i.test(source)) {
      const dir = normalizePath(file.slice(0, file.lastIndexOf('/')));
      const projectDir = dir || basename(file, '.csproj');
      testProjectDirs.push(projectDir);
      const framework = /\bxunit\b/i.test(source) ? 'xunit'
        : /\bnunit\b/i.test(source) ? 'nunit' : 'mstest';
      addStack(stacks, framework, `${framework} from ${file}`);
    }
  }

  const codeFiles = files.filter((file) => CODE_EXTENSIONS.includes(extname(file).toLowerCase()));
  const existingDirectories = new Set(walked.directories);
  const outputExcludes = [...existingDirectories]
    .filter((dir) => OUTPUT_DIRECTORIES.has(basename(dir)) && !dir.startsWith('.graph/'))
    .map((dir) => `${dir}/**`);
  const isDotnet = stacks.has('.NET');
  const exclude = [...new Set([
    ...(DEFAULT_CONFIG.exclude ?? []),
    ...outputExcludes,
    ...(isDotnet ? ['**/bin/**', '**/obj/**'] : []),
    '**/*.min.js',
  ])];
  const generatedExcludes = generatedDupExcludes(walked);

  const testGlobs = [];
  const hasTestStack = hasNodeTests || ['vitest', 'jest', '@playwright/test'].some((id) => stacks.has(id)) ||
    testProjectDirs.length > 0;
  if (hasTestStack) {
    for (const glob of TEST_GLOBS) {
      if (files.some((file) => matchesGlob(file, [glob]))) testGlobs.push(glob);
    }
  }
  for (const dir of testProjectDirs) {
    const glob = `${dir}/**`;
    if (!testGlobs.includes(glob)) testGlobs.push(glob);
  }

  const pageGlobs = [];
  if (stacks.has('next')) {
    pageGlobs.push('**/app/**/page.tsx', '**/app/**/page.jsx');
  }
  if (existingDirectories.has('src/pages')) pageGlobs.push('src/pages/**');

  const presetBundle = loadPresets({
    root,
    stacks: [...stacks].map(([id]) => id),
    includeHub,
  });
  const config = {
    ...presetBundle.config,
    codeExtensions: presetBundle.config.codeExtensions
      .filter((extension) => files.some((file) => extname(file).toLowerCase() === extension)),
    exclude: [...new Set([...presetBundle.config.exclude, ...exclude])],
    testGlobs: [...new Set([...presetBundle.config.testGlobs, ...testGlobs])]
      .filter((glob) => files.some((file) => matchesGlob(file, [glob]))),
    pageGlobs: [...new Set([...presetBundle.config.pageGlobs, ...pageGlobs])],
    dup: {
      ...presetBundle.config.dup,
      exclude: [...new Set([
        ...(presetBundle.config.dup?.exclude ?? []),
        ...generatedExcludes.map(({ pattern }) => pattern),
      ])],
    },
    plugins: [],
    repo: basename(resolve(root)),
  };
  return {
    config,
    stacks: [...stacks].map(([id, evidence]) => ({ id, evidence })),
    files,
    codeFiles,
    packageFiles: packages.map(({ path }) => path),
    testProjectDirs,
    generatedExcludes,
    presetSources: presetBundle.applied,
    presetValueSources: presetBundle.sources,
  };
}

function writeStarterFiles(root) {
  const graphDir = join(root, '.graph');
  mkdirSync(graphDir, { recursive: true });
  writeFileSync(join(graphDir, 'probes.mjs'), `// Example:\n// export default [{ name: 'check stays green', async edit(root, kit) { return kit; } }];\nexport default [];\n`);
  writeFileSync(join(graphDir, 'README.md'), [
    '# Project Graph',
    '`.graph/` stores the project graph, plans, probes and check output.',
    'Run `pg init` to create or refresh the starter configuration.',
    'Run `pg plan new <id> --goal "..."` before a change.',
    'Run `pg plan impact <id> --step 1` to inspect callers and reuse.',
    'Run `pg plan use <id> --step 1` to activate the step.',
    'Run `pg check --plan <id> --step 1` after editing.',
    'Run `pg capture <id> --step 1` to record the result.',
    'Run `pg dups` to audit near-duplicate functions.',
    'See `docs/CONFIG.md` and the product `README.md` for details.',
  ].join('\n') + '\n');
}

function ensureGraphGitignore(root) {
  const path = join(root, '.graph', '.gitignore');
  const desired = 'out/\n';
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const wrote = current !== desired;
  if (wrote) writeFileSync(path, desired);
  return { path: '.graph/.gitignore', wrote };
}

function formatDuplicateSummary(pair) {
  if (pair.shapeOnly) return `dup ${pair.left} ~ ${pair.right} (same shape ${pair.shape.toFixed(2)}, names differ.)`;
  const marks = [pair.name ? 'name' : ''].filter(Boolean);
  return `dup ${pair.left} ~ ${pair.right} (body ${pair.body.toFixed(2)}${marks.length ? `, ${marks.join(', ')}` : ''})`;
}

function formatExclusionEvidence(evidence) {
  const unique = [...new Set(evidence)];
  const examples = unique.slice(0, 2);
  const remaining = unique.length - examples.length;
  return `${examples.join('; ')}${remaining ? `; (+${remaining} more)` : ''}`;
}

export function formatInitSummary({ root, detection, indexStats, symbols, graph, duplicates, graphGitignore, durationMs, hubWarning, probeResults = [] }) {
  const lines = [
    `pg init · ${root} · ${(durationMs / 1000).toFixed(1)} s`,
    `indexed: ${indexStats.files} files (${indexStats.parsed} parsed, ${indexStats.cached} cached) · ${symbols.length} symbols · ${symbols.filter((symbol) => symbol.kind === 'Route').length} routes · ${(graph.edges ?? []).filter((edge) => edge.kind === 'CALLS').length} call edges`,
    `stacks: ${detection.stacks.length ? detection.stacks.map((stack) => `${stack.id} [${stack.evidence.join('; ')}]`).join(', ') : 'none detected'}`,
    `presets: ${detection.presetSources?.map(({ stack, source }) =>
      stack === 'base' ? 'base (built-in)' : `preset ${stack} (${source})`).join(', ') || 'base (built-in)'}`,
    `generated dup excludes: ${detection.generatedExcludes.length
      ? detection.generatedExcludes.map(({ pattern, evidence }) => `${pattern} [${formatExclusionEvidence(evidence)}]`).join(', ')
      : 'none'}`,
    `graph gitignore: ${graphGitignore.wrote ? 'wrote' : 'kept'} ${graphGitignore.path} (out/)`,
    `hidden twin pairs: ${duplicates.hiddenTwinPairs ?? 0}`,
    ...(probeResults.length ? probeResults : []),
    'top duplicates:',
  ];
  lines.push(...duplicates.slice(0, 5).map(formatDuplicateSummary));
  lines.push(
    'next:',
    '  pg plan new <id> --goal "..."',
    '  pg plan impact <id> --step 1',
    '  pg check --plan <id> --step 1',
  );
  if (hubWarning) lines.push(`warning: ${hubWarning}`);
  return lines.join('\n');
}

export async function initProject({ root = process.cwd(), dryRun = false, force = false, probes = false } = {}) {
  const resolvedRoot = resolve(root);
  const graphPath = join(resolvedRoot, '.graph', 'graph.json');
  if (existsSync(graphPath) && !force && !dryRun) {
    throw new Error(`graph.json already exists at ${graphPath}; use --force to overwrite`);
  }
  const detection = detectStacks(resolvedRoot);
  if (dryRun) return { root: resolvedRoot, detection, config: detection.config, dryRun: true };

  mkdirSync(join(resolvedRoot, '.graph'), { recursive: true });
  writeFileSync(graphPath, `${JSON.stringify(detection.config, null, 2)}\n`);
  writeStarterFiles(resolvedRoot);
  const graphGitignore = ensureGraphGitignore(resolvedRoot);

  const started = Date.now();
  const engine = createLocalEngine({ root: resolvedRoot, config: detection.config });
  const indexStats = await engine.index();
  const symbols = [...engine.facts.values()].flatMap((facts) => facts.symbols ?? []);
  const graph = await engine.projectGraph();
  const twins = readJsonIfPresent(join(resolvedRoot, '.graph', 'twins.json'), { groups: [], distinct: [] });
  const duplicates = auditDuplicates(symbols, detection.config, twins);
  const probeResult = probes ? await suggestProbes({
    root: resolvedRoot,
    config: detection.config,
    detection,
  }) : null;
  const result = {
    root: resolvedRoot,
    detection,
    config: detection.config,
    indexStats,
    symbols,
    graph,
    duplicates,
    graphGitignore,
    dryRun: false,
    probeResults: probeResult?.results ?? [],
    probes: probeResult?.probes ?? [],
  };
  try {
    result.hubProject = registerProject({ root: resolvedRoot, stacks: detection.stacks });
  } catch (error) {
    result.hubWarning = `hub unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  result.summary = formatInitSummary({ ...result, durationMs: Date.now() - started });
  return result;
}

function parseInitArgs(argv) {
  const args = { root: process.cwd(), dryRun: false, force: false, probes: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--root') {
      if (!argv[index + 1]) throw new Error('--root requires a directory');
      args.root = argv[++index];
    } else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--force') args.force = true;
    else if (arg === '--probes') args.probes = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return args;
}

export async function initMain(argv = process.argv.slice(2)) {
  const args = parseInitArgs(argv);
  const result = await initProject(args);
  if (result.dryRun) {
    process.stdout.write(`${JSON.stringify(result.config, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`${result.summary}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  initMain().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
