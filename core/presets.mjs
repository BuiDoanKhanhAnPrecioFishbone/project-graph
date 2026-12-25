import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PRODUCT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN_DIR = join(PRODUCT_ROOT, 'presets');
const LIST_KEYS = ['codeExtensions', 'exclude', 'testGlobs', 'pageGlobs'];
const DUP_LIST_KEYS = ['exclude'];
const SCALAR_KEYS = ['engine', 'repo'];

function presetSlug(stack) {
  return String(stack)
    .replace(/^@azure\/functions$/, 'azure-functions')
    .replace(/^@playwright\/test$/, 'playwright-test')
    .replace(/^node --test$/, 'node-test')
    .replace(/^\.NET$/, 'dotnet')
    .replaceAll('@', '')
    .replaceAll('/', '-')
    .replaceAll(' ', '-');
}

function readPreset(path) {
  if (!existsSync(path)) return null;
  const value = JSON.parse(readFileSync(path, 'utf8'));
  return value && typeof value === 'object' ? value : null;
}

function presetHome() {
  return resolve(process.env.PG_HOME || join(homedir(), '.project-graph'), 'presets');
}

function projectSource(root) {
  const projectsPath = join(dirname(presetHome()), 'projects.json');
  const record = readPreset(projectsPath);
  const resolved = resolve(root);
  const project = record?.projects?.find((item) => (item.roots?.length ? item.roots : [item.root])
    .some((root) => resolve(root) === resolved));
  return project?.id || basename(resolved);
}

function union(target, values) {
  for (const value of values ?? []) if (!target.includes(value)) target.push(value);
}

function mergePreset(config, preset, source, sources) {
  if (!preset) return;
  for (const key of LIST_KEYS) {
    if (Array.isArray(preset[key])) {
      union(config[key], preset[key]);
      if (preset[key].length) sources[key] = source;
    }
  }
  for (const key of SCALAR_KEYS) {
    if (preset[key] !== undefined) {
      config[key] = preset[key];
      sources[key] = source;
    }
  }
  if (preset.dup && typeof preset.dup === 'object') {
    config.dup ??= {};
    for (const key of Object.keys(preset.dup)) {
      if (key === 'exclude' && Array.isArray(preset.dup[key])) {
        union(config.dup.exclude, preset.dup[key]);
        if (preset.dup[key].length) sources['dup.exclude'] = source;
      } else if (preset.dup[key] !== undefined) {
        config.dup[key] = preset.dup[key];
        sources[`dup.${key}`] = source;
      }
    }
  }
  if (preset.hook && typeof preset.hook === 'object') {
    config.hook ??= {};
    for (const [key, value] of Object.entries(preset.hook)) {
      config.hook[key] = value;
      sources[`hook.${key}`] = source;
    }
  }
}

export function loadPresets({ root = process.cwd(), stacks = [], includeHub = true } = {}) {
  const stackIds = [...new Set(stacks.map((stack) => typeof stack === 'string' ? stack : stack.id).filter(Boolean))];
  const config = {
    engine: 'local',
    codeExtensions: [],
    exclude: [],
    testGlobs: [],
    pageGlobs: [],
    dup: { exclude: [] },
    hook: {},
  };
  const sources = {};
  mergePreset(config, readPreset(join(BUILTIN_DIR, 'base.json')), 'base (built-in)', sources);
  const applied = [{ stack: 'base', source: 'built-in' }];
  const project = projectSource(root);
  for (const stack of stackIds) {
    const builtin = readPreset(join(BUILTIN_DIR, `${presetSlug(stack)}.json`));
    if (builtin) {
      mergePreset(config, builtin, `preset ${stack} (built-in)`, sources);
      applied.push({ stack, source: 'built-in' });
    }
    if (includeHub) {
      const hub = readPreset(join(presetHome(), `${presetSlug(stack)}.json`));
      if (hub) {
        const source = hub.source || project;
        mergePreset(config, hub, `preset ${stack} (hub:${source})`, sources);
        applied.push({ stack, source: `hub:${source}` });
      }
    }
  }
  return { config, sources, applied };
}

export function builtInPreset(root, stack) {
  return readPreset(join(BUILTIN_DIR, `${presetSlug(stack)}.json`));
}

export function hubPresetPath(stack, home = dirname(presetHome())) {
  return join(home, 'presets', `${presetSlug(stack)}.json`);
}

export { BUILTIN_DIR, LIST_KEYS, DUP_LIST_KEYS, presetHome, presetSlug };
