import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createLocalEngine } from './engine-local.mjs';
import { readJsonIfPresent } from './config.mjs';
import { copyMethod, addPublicMethod } from './probe-kit.mjs';
import { generateCandidates as generateSpeed } from '../probes/lib/speed.mjs';
import { generateCandidates as generateCallers } from '../probes/lib/callers.mjs';
import { generateCandidates as generateRoute } from '../probes/lib/route.mjs';
import { generateCandidates as generateDuplicate } from '../probes/lib/duplicate.mjs';
import { generateCandidates as generateNewSurface } from '../probes/lib/new-surface.mjs';
import { generateCandidates as generateTwin } from '../probes/lib/twin.mjs';

const PRODUCT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GENERATORS = [
  ['speed', generateSpeed],
  ['callers', generateCallers],
  ['route', generateRoute],
  ['duplicate', generateDuplicate],
  ['new surface', generateNewSurface],
  ['twin', generateTwin],
];

function command(args, cwd) {
  return spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), ...args], {
    cwd, encoding: 'utf8', windowsHide: true,
  });
}

function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

async function copyAsGit(root) {
  const destination = await mkdtemp(join(tmpdir(), 'project-graph-probe-suggest-'));
  await cp(root, destination, {
    recursive: true,
    filter: (source) => {
      const normalized = source.replaceAll('\\', '/');
      return !normalized.includes('/.git/') && !normalized.endsWith('/.git');
    },
  });
  for (const args of [
    ['init', '-q'],
    ['config', 'user.email', 'project-graph@example.invalid'],
    ['config', 'user.name', 'Project Graph'],
    ['add', '.'],
    ['commit', '-qm', 'probe baseline'],
  ]) {
    const result = git(args, destination);
    if (result.status !== 0) throw new Error(result.stderr || `git ${args[0]} failed`);
  }
  return destination;
}

function resultJson(result) {
  try { return JSON.parse(result.stdout); } catch { return null; }
}

function satisfies(probe, result, started) {
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const actual = resultJson(result);
  const duration = Number(actual?.durationSeconds);
  const elapsed = Number.isFinite(duration) ? duration : (Date.now() - started) / 1000;
  return result.status === (probe.exit ?? 1) &&
    (probe.expect ?? []).every((pattern) => new RegExp(pattern).test(output)) &&
    !(probe.notExpect ?? []).some((pattern) => new RegExp(pattern).test(output)) &&
    (probe.maxSeconds == null || elapsed < probe.maxSeconds);
}

async function resetCopy(root) {
  const restored = git(['checkout', '--', '.'], root);
  if (restored.status !== 0) throw new Error(restored.stderr || 'git checkout reset failed');
  const cleaned = git(['clean', '-fd'], root);
  if (cleaned.status !== 0) throw new Error(cleaned.stderr || 'git clean reset failed');
}

export async function verifyProbe(root, probe) {
  let working;
  try {
    working = await copyAsGit(root);
    const started = Date.now();
    const kit = {
      read: (path) => readFile(path, 'utf8'),
      write: (path, content) => writeFile(path, content),
      insertInFunction: (raw, name, line) => {
        const open = raw.indexOf('{', raw.indexOf(`function ${name}`));
        return `${raw.slice(0, open + 1)}\n${line}${raw.slice(open + 1)}`;
      },
      insertInMethod: (raw, name, line) => {
        const open = raw.indexOf('{', raw.indexOf(`${name}(`));
        return `${raw.slice(0, open + 1)}\n${line}${raw.slice(open + 1)}`;
      },
      copyMethod,
      addPublicMethod,
      copyFunction: (raw, name, newName) => {
        const marker = new RegExp(`function\\s+${name}\\s*\\(`).exec(raw);
        if (!marker) throw new Error(`function ${name} not found`);
        const open = raw.indexOf('{', marker.index);
        let depth = 0;
        let close = -1;
        for (let index = open; index < raw.length; index++) {
          if (raw[index] === '{') depth++;
          else if (raw[index] === '}' && --depth === 0) { close = index; break; }
        }
        return `export function ${newName}(${raw.slice(marker.index + marker[0].length, close + 1)}`;
      },
    };
    await probe.edit(working, kit);
    const passResult = command(['check', '--root', working, '--base', 'HEAD', '--json'], PRODUCT_ROOT);
    const pass = satisfies(probe, passResult, started);

    await resetCopy(working);
    const failStarted = Date.now();
    const failResult = command(['check', '--root', working, '--base', 'HEAD', '--json'], PRODUCT_ROOT);
    const failProof = !satisfies(probe, failResult, failStarted);
    return { pass, failProof, output: `${passResult.stdout ?? ''}${passResult.stderr ?? ''}` };
  } finally {
    if (working) await rm(working, { recursive: true, force: true });
  }
}

function probeSource(probe) {
  const fields = [
    `  name: ${JSON.stringify(probe.name)}`,
    `  ${probe.editSource}`,
    `  command: ${JSON.stringify(probe.command)}`,
    `  expect: ${JSON.stringify(probe.expect ?? [])}`,
    `  notExpect: ${JSON.stringify(probe.notExpect ?? [])}`,
    `  exit: ${probe.exit ?? 1}`,
  ];
  if (probe.maxSeconds != null) fields.push(`  maxSeconds: ${probe.maxSeconds}`);
  return `{\n${fields.join(',\n')}\n}`;
}

export function renderProbeModule(probes) {
  return [
    "import { join } from 'node:path';",
    '',
    'export default [',
    probes.map(probeSource).join(',\n'),
    '];',
    '',
  ].join('\n');
}

export async function suggestProbes({ root = process.cwd(), config, detection = null } = {}) {
  const graphConfig = config ?? readJsonIfPresent(join(root, '.graph', 'graph.json'), {});
  const engine = createLocalEngine({ root, config: graphConfig });
  await engine.index();
  const symbols = await engine.allSymbols();
  const graph = await engine.projectGraph();
  const twins = readJsonIfPresent(join(root, '.graph', 'twins.json'), { groups: [], distinct: [] });
  const context = { root, config: graphConfig, detection, symbols, graph, twins };
  const written = [];
  const results = [];
  for (const [label, generator] of GENERATORS) {
    const generated = generator(context);
    const candidates = Array.isArray(generated) ? generated : (generated.reason ? [] : [generated]);
    if (!candidates.length) {
      results.push(`skipped ${label}: ${generated.reason ?? 'no candidate found'}`);
      continue;
    }
    const attempts = candidates.slice(0, 5);
    let lastReason = 'probe did not pass';
    let selected = null;
    for (const candidate of attempts) {
      const probe = {
        ...candidate,
        edit: async (probeRoot, kit) => {
          const targetPath = join(probeRoot, candidate.target?.split('#')[0] ?? candidate.filePath);
          const raw = await kit.read(targetPath);
          if (candidate.editKind === 'csharp-copy') {
            await kit.write(targetPath, kit.copyMethod(raw, candidate.sourceName, candidate.copyFunction, candidate.className));
          } else if (candidate.editKind === 'function-copy') {
            const copy = kit.copyFunction(raw, candidate.sourceName ?? candidate.targetName, candidate.copyFunction);
            await kit.write(targetPath, `${raw}\n${copy}\n`);
          } else if (candidate.editKind === 'csharp-surface') {
            await kit.write(targetPath, kit.addPublicMethod(raw, candidate.className, candidate.expect[0].split('#').at(-1)));
          } else if (candidate.editKind === 'new-surface') {
            const name = candidate.expect[0].split('#').at(-1);
            await kit.write(targetPath, `${raw}\nexport function ${name}() { return null; }\n`);
          } else {
            const method = candidate.kind === 'Method' ? kit.insertInMethod : kit.insertInFunction;
            await kit.write(targetPath, method(raw, candidate.targetName, `  // pg probe ${candidate.name}\n`));
          }
        },
      };
      const verification = await verifyProbe(root, probe);
      if (verification.pass && verification.failProof) {
        selected = candidate;
        break;
      }
      lastReason = !verification.pass ? 'probe did not pass' : 'fail proof did not fail';
    }
    if (!selected) {
      results.push(`skipped ${label}: ${attempts.length} candidates, none passed (${lastReason})`);
      continue;
    }
    written.push(selected);
    results.push(`probe ${label}: ${selected.target ?? selected.route ?? 'generated'} · pass · fail-proof ok`);
  }
  await mkdir(join(root, '.graph'), { recursive: true });
  await writeFile(join(root, '.graph', 'probes.mjs'), renderProbeModule(written));
  return { probes: written, results };
}

export { GENERATORS };
