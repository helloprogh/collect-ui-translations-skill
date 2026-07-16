import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { walk } from './source-analysis.mjs';

export async function loadLocaleMap(config) {
  const sources = config.localeSources.length
    ? config.localeSources
    : config.chineseLocale ? [{ file: config.chineseLocale, prefix: '' }] : [];
  if (!sources.length) throw new Error('未配置 localeSources。请先分析 i18n 初始化和语言包装载方式。');
  const values = new Map();
  for (const source of sources) {
    const locale = await loadLocaleFile(source.file);
    for (const [key, value] of flattenLocale(locale, source.prefix)) {
      if (values.has(key)) throw new Error(`多个语言源生成了重复 key path: ${key}`);
      values.set(key, value);
    }
  }
  return values;
}

export async function loadLocaleFile(file) {
  const textValue = await fs.readFile(file, 'utf8');
  if (/\.json$/i.test(file)) return JSON.parse(textValue);
  if (/\.ya?ml$/i.test(file)) return YAML.parse(textValue);
  throw new Error(`暂不支持直接解析该语言文件类型: ${file}。请在 i18n 分析阶段提供 JSON/YAML 来源。`);
}

export async function analyzeI18nStructure(config) {
  const allFiles = await walk(config.projectRoot);
  const codeFiles = allFiles.filter(file => /\.(?:vue|ts|js|tsx|jsx)$/i.test(file));
  const localeToken = /(?:^|[/_.-])(?:zh(?:-[A-Za-z]+)?|cn|chinese|en(?:-[A-Za-z]+)?|english|locale|locales|i18n|lang|langs)(?:[/_.-]|$)/i;
  const localeFiles = allFiles.filter(file => /\.(?:json|ya?ml)$/i.test(file) && localeToken.test(file));
  const entryEvidence = [];
  for (const file of codeFiles) {
    const text = await fs.readFile(path.join(config.projectRoot, file), 'utf8');
    if (/createI18n|vue-i18n|i18next|intl|locale/i.test(text)) {
      entryEvidence.push({ file, signals: [...new Set([...text.matchAll(/createI18n|vue-i18n|i18next|localStorage|sessionStorage|cookie|navigator\.language/g)].map(m => m[0]))] });
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    configuredSources: config.localeSources.map(source => ({ file: path.relative(config.projectRoot, source.file).replaceAll('\\', '/'), prefix: source.prefix })),
    configuredEnglishSources: config.englishLocaleSourceMetadata.map(source => ({ file: path.relative(config.projectRoot, source.file).replaceAll('\\', '/'), prefix: source.prefix })),
    candidateLocaleFiles: localeFiles,
    candidateChineseLocaleFiles: localeFiles.filter(file => /(?:^|[/_.-])(?:zh(?:-[A-Za-z]+)?|cn|chinese)(?:[/_.-]|$)/i.test(file)),
    candidateEnglishLocaleFiles: localeFiles.filter(file => /(?:^|[/_.-])(?:en(?:-[A-Za-z]+)?|english)(?:[/_.-]|$)/i.test(file)),
    i18nEntryCandidates: entryEvidence,
    instructions: ['检查语言包 import 和 messages 合并结构', '确认中文文件的完整 key path 前缀；英文文件只确认路径和挂载前缀，不读取翻译值',
      '确认应用读取语言 Cookie 的真实名称与源码位置；正式任务在首次导航前写入配置的 <cookie-key>=zh_CN',
      '将 Cookie 读取依据写入 localeSetup.sourceEvidence，并为每个截图场景选择可见中文 localeVerification',
      '将确认结果写入项目配置 localeSources 与 englishLocaleSources', '任务生成阶段禁止读取英文语言包', '不要按目录名猜测前缀；Cookie 名必须有源码依据，中文值必须固定为 zh_CN']
  };
}

export function flattenLocale(value, prefix = '', output = new Map()) {
  if (typeof value === 'string') {
    if (prefix) output.set(prefix, value);
    return output;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return output;
  for (const [key, child] of Object.entries(value)) flattenLocale(child, prefix ? `${prefix}.${key}` : key, output);
  return output;
}
