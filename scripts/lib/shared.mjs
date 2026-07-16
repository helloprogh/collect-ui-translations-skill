import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command };
  for (let i = 0; i < rest.length; i += 1) {
    if (!rest[i].startsWith('--')) throw new Error(`Unexpected argument: ${rest[i]}`);
    const key = rest[i].slice(2);
    const value = rest[i + 1];
    if (!value || value.startsWith('--')) args[key] = true;
    else { args[key] = value; i += 1; }
  }
  return args;
}

export async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

export async function canonicalPath(target) {
  let cursor = path.resolve(target); const suffix = [];
  while (!await exists(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(path.basename(cursor)); cursor = parent;
  }
  const realBase = await fs.realpath(cursor);
  return path.resolve(realBase, ...suffix);
}

export function absolute(root, value) {
  return path.isAbsolute(value) ? value : path.resolve(root, value);
}

export function safeName(value) {
  return value.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '') || 'task';
}

export function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function isInside(parent, child, strict = false) {
  const relative = path.relative(parent, child);
  if (relative === '') return !strict;
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function requireInside(parent, child, label, strict = false) {
  if (!isInside(parent, child, strict)) throw new Error(`${label} 必须位于 ${parent}${strict ? ' 的子目录中' : ' 中'}: ${child}`);
}

export function requireOutside(parent, child, label) {
  if (isInside(parent, child)) throw new Error(`${label} 必须位于项目目录之外: ${child}`);
}

export function normalizeRoute(route) {
  const value = route.startsWith('/') ? route : `/${route}`;
  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}
