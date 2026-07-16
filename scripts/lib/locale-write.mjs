import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { exists } from './shared.mjs';

function relativeSegments(keyPath, prefix) {
  if (!prefix) return keyPath.split('.');
  if (keyPath === prefix) return [];
  if (!keyPath.startsWith(`${prefix}.`)) return null;
  return keyPath.slice(prefix.length + 1).split('.');
}

function resolveSource(keyPath, sources) {
  const candidates = sources
    .map(source => ({ source, segments: relativeSegments(keyPath, source.prefix) }))
    .filter(item => item.segments !== null)
    .sort((a, b) => b.source.prefix.length - a.source.prefix.length);
  if (!candidates.length) throw new Error(`回稿 key path 无法映射到 englishLocaleSources: ${keyPath}`);
  if (!candidates[0].segments.length) throw new Error(`回稿 key path 不能直接覆盖语言文件根节点: ${keyPath}`);
  if (candidates[1] && candidates[1].source.prefix.length === candidates[0].source.prefix.length) {
    throw new Error(`回稿 key path 同时匹配多个英文语言源: ${keyPath}`);
  }
  return candidates[0];
}

function setObjectPath(root, segments, value, keyPath) {
  let cursor = root;
  for (const segment of segments.slice(0, -1)) {
    if (cursor[segment] === undefined) cursor[segment] = {};
    if (!cursor[segment] || typeof cursor[segment] !== 'object' || Array.isArray(cursor[segment])) {
      throw new Error(`英文语言包中的中间节点不是对象，无法写入 ${keyPath}: ${segment}`);
    }
    cursor = cursor[segment];
  }
  cursor[segments.at(-1)] = value;
}

async function loadEditor(file) {
  const text = await fs.readFile(file, 'utf8');
  if (/\.json$/i.test(file)) {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`英文 JSON 语言文件根节点必须是对象: ${file}`);
    return { type: 'json', file, original: text, value };
  }
  if (/\.ya?ml$/i.test(file)) {
    const document = YAML.parseDocument(text, { keepSourceTokens: true });
    if (document.errors.length) throw document.errors[0];
    return { type: 'yaml', file, original: text, value: document };
  }
  throw new Error(`暂不支持写入该英文语言文件类型: ${file}。仅支持 JSON/YAML。`);
}

function serialize(editor) {
  if (editor.type === 'yaml') return String(editor.value);
  const eol = editor.original.includes('\r\n') ? '\r\n' : '\n';
  const pretty = /\r?\n/.test(editor.original);
  const indent = pretty ? (editor.original.match(/\r?\n([ \t]+)"/)?.[1] ?? '  ') : 0;
  const trailingEol = /\r?\n$/.test(editor.original);
  const json = JSON.stringify(editor.value, null, indent).replaceAll('\n', eol);
  return trailingEol ? `${json}${eol}` : json;
}

async function transactionalWriteText(entries) {
  const prepared = [];
  try {
    for (const entry of entries) {
      const token = `${process.pid}-${crypto.randomUUID()}`;
      const temporary = `${entry.file}.${token}.tmp`;
      const backup = `${entry.file}.${token}.bak`;
      const stat = await fs.stat(entry.file);
      await fs.writeFile(temporary, entry.text, { mode: stat.mode });
      prepared.push({ ...entry, temporary, backup, published: false });
    }
    for (const item of prepared) {
      await fs.rename(item.file, item.backup);
      await fs.rename(item.temporary, item.file);
      item.published = true;
    }
    for (const item of prepared) await fs.rm(item.backup, { force: true });
  } catch (error) {
    for (const item of [...prepared].reverse()) {
      if (item.published && await exists(item.file)) await fs.rm(item.file, { force: true }).catch(() => {});
      if (await exists(item.backup)) await fs.rename(item.backup, item.file).catch(() => {});
      await fs.rm(item.temporary, { force: true }).catch(() => {});
    }
    throw error;
  }
}

export async function applyLocaleTranslations(sources, translations, { dryRun = false } = {}) {
  const editors = new Map();
  const touched = new Set();
  for (const [keyPath, english] of translations) {
    const { source, segments } = resolveSource(keyPath, sources);
    let editor = editors.get(source.file);
    if (!editor) {
      editor = await loadEditor(source.file);
      editors.set(source.file, editor);
    }
    if (editor.type === 'yaml') editor.value.setIn(segments, english);
    else setObjectPath(editor.value, segments, english, keyPath);
    touched.add(source.file);
  }
  const entries = [...touched].map(file => ({ file, text: serialize(editors.get(file)) }));
  if (!dryRun) await transactionalWriteText(entries);
  return { updated: translations.size, modifiedFiles: [...touched], dryRun };
}
