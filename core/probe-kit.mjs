import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function findFunction(raw, name) {
  const marker = new RegExp(`function\\s+${name}\\s*\\(`).exec(raw);
  if (!marker) throw new Error(`function ${name} not found`);
  const open = raw.indexOf('{', marker.index);
  if (open < 0) throw new Error(`body for ${name} not found`);
  return { marker, open };
}

export function insertInFunction(raw, name, line) {
  const { open } = findFunction(raw, name);
  return `${raw.slice(0, open + 1)}\n${line}${raw.slice(open + 1)}`;
}

export function insertInMethod(raw, name, line) {
  const marker = new RegExp(`\\b${name}\\s*\\(`).exec(raw);
  if (!marker) throw new Error(`method ${name} not found`);
  const open = raw.indexOf('{', marker.index);
  if (open < 0) throw new Error(`body for ${name} not found`);
  return `${raw.slice(0, open + 1)}\n${line}${raw.slice(open + 1)}`;
}

export function copyFunction(raw, name, newName) {
  const { marker, open } = findFunction(raw, name);
  let depth = 0;
  let close = -1;
  for (let i = open; i < raw.length; i++) {
    if (raw[i] === '{') depth++;
    else if (raw[i] === '}' && --depth === 0) {
      close = i;
      break;
    }
  }
  if (close < 0) throw new Error(`body for ${name} not found`);
  return `export function ${newName}(${raw.slice(marker.index + marker[0].length, close + 1)}`;
}

export function createProbeKit() {
  return {
    insertInFunction,
    insertInMethod,
    copyFunction,
    read: (path) => readFile(path, 'utf8'),
    write: (path, content) => writeFile(path, content),
    writePlan: async (root, id, steps) => {
      const dir = join(root, '.graph', 'plans', id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'plan.json'), `${JSON.stringify({ id, goal: 'probe', steps }, null, 2)}\n`);
    },
  };
}
