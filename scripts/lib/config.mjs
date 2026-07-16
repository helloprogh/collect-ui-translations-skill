import fs from 'node:fs/promises';
import path from 'node:path';
import { absolute, canonicalPath, exists, isInside, requireInside } from './shared.mjs';

const TEMP_MARKER = '.collect-ui-translations-temp.json';
const TEMP_PURPOSE = 'collect-ui-translations-task-workspace';

function boundedNumber(value, fallback, min, max, label) {
  const number = Number(value ?? fallback);
  if (!Number.isFinite(number)) throw new Error(`${label} 必须是有限数字`);
  return Math.max(min, Math.min(max, number));
}

function assertTempLayout(config) {
  requireInside(config.projectRoot, config.tempDir, 'tempDir', true);
  requireInside(config.outputRoot, config.tempDir, 'tempDir', true);
  if (isInside(config.tempDir, config.taskOutputDir)) throw new Error('taskOutputDir 不能位于 tempDir 中，否则清理会删除任务 Excel');
}

export async function ensureTempWorkspace(config) {
  assertTempLayout(config);
  await fs.mkdir(config.tempDir, { recursive: true });
  const markerFile = path.join(config.tempDir, TEMP_MARKER);
  if (await exists(markerFile)) {
    const stat = await fs.lstat(markerFile);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`临时目录安全标记非法: ${markerFile}`);
    const marker = JSON.parse(await fs.readFile(markerFile, 'utf8'));
    if (marker.schemaVersion !== 1 || marker.purpose !== TEMP_PURPOSE || marker.projectRoot !== config.projectRoot || marker.tempDir !== config.tempDir) {
      throw new Error(`临时目录安全标记与当前项目不匹配: ${markerFile}`);
    }
    return markerFile;
  }
  const entries = await fs.readdir(config.tempDir);
  if (entries.length) throw new Error(`tempDir 已存在且不是本 Skill 创建的专用临时目录，拒绝写入或清理: ${config.tempDir}`);
  await fs.writeFile(markerFile, JSON.stringify({ schemaVersion: 1, purpose: TEMP_PURPOSE, projectRoot: config.projectRoot, tempDir: config.tempDir }, null, 2), { flag: 'wx' });
  return markerFile;
}

export async function cleanupTempWorkspace(config) {
  assertTempLayout(config);
  const markerFile = path.join(config.tempDir, TEMP_MARKER);
  if (!await exists(markerFile)) throw new Error(`临时目录缺少安全标记，拒绝删除: ${config.tempDir}`);
  const stat = await fs.lstat(markerFile);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`临时目录安全标记非法，拒绝删除: ${markerFile}`);
  const marker = JSON.parse(await fs.readFile(markerFile, 'utf8'));
  if (marker.schemaVersion !== 1 || marker.purpose !== TEMP_PURPOSE || marker.projectRoot !== config.projectRoot || marker.tempDir !== config.tempDir) {
    throw new Error(`临时目录安全标记与当前项目不匹配，拒绝删除: ${markerFile}`);
  }
  await fs.rm(config.tempDir, { recursive: true });
}

export async function loadConfig(configPath, { requireLocales = true, requireBaseUrl = true, requireEnglishLocales = false } = {}) {
  if (!configPath) throw new Error('--config is required');
  const configFile = await canonicalPath(configPath);
  const raw = JSON.parse(await fs.readFile(configFile, 'utf8'));
  for (const key of ['projectName', 'projectRoot', ...(requireBaseUrl ? ['baseUrl'] : [])]) {
    if (!raw[key]) throw new Error(`Missing config field: ${key}`);
  }
  if (requireBaseUrl) { try { new URL(raw.baseUrl); } catch { throw new Error('baseUrl 必须是有效的绝对 URL'); } }
  if (requireLocales && !raw.chineseLocale && !raw.localeSources?.length) throw new Error('必须配置 chineseLocale 或分析后生成的 localeSources');
  if (requireEnglishLocales && !raw.englishLocaleSources?.length) throw new Error('必须先分析 i18n 初始化并配置 englishLocaleSources');
  if (!path.isAbsolute(raw.projectRoot)) throw new Error('projectRoot 必须是绝对路径');
  const root = await fs.realpath(path.normalize(raw.projectRoot));
  const outputRoot = await canonicalPath(raw.outputRoot ? absolute(root, raw.outputRoot) : path.join(root, '.ui-translation'));
  const tempDir = await canonicalPath(raw.tempDir ? absolute(root, raw.tempDir) : path.join(outputRoot, '.tmp'));
  requireInside(root, outputRoot, 'outputRoot', true);
  requireInside(outputRoot, tempDir, 'tempDir', true);
  if (isInside(tempDir, configFile)) throw new Error('配置文件不能位于 tempDir 中，否则任务完成清理后无法导入回稿');

  const taskOutputDir = await canonicalPath(absolute(outputRoot, raw.taskOutputDir ?? 'tasks'));
  const screenshotDir = await canonicalPath(absolute(tempDir, raw.screenshotDir ?? 'screenshots'));
  const workDir = await canonicalPath(raw.workDir ? absolute(tempDir, raw.workDir) : path.join(tempDir, 'work'));
  requireInside(outputRoot, taskOutputDir, 'taskOutputDir');
  requireInside(tempDir, screenshotDir, 'screenshotDir');
  requireInside(tempDir, workDir, 'workDir');
  if (isInside(tempDir, taskOutputDir)) throw new Error('taskOutputDir 不能位于 tempDir 中，否则清理会删除任务 Excel');

  const chineseLocale = raw.chineseLocale ? await canonicalPath(absolute(root, raw.chineseLocale)) : undefined;
  const localeSources = [];
  for (const source of raw.localeSources ?? []) localeSources.push({ file: await canonicalPath(absolute(root, source.file)), prefix: source.prefix ?? '' });
  const englishLocaleSourceMetadata = [];
  for (const source of raw.englishLocaleSources ?? []) englishLocaleSourceMetadata.push({ file: await canonicalPath(absolute(root, source.file)), prefix: source.prefix ?? '' });
  const englishLocaleSources = requireEnglishLocales ? englishLocaleSourceMetadata : [];
  if (chineseLocale) requireInside(root, chineseLocale, 'chineseLocale');
  for (const source of localeSources) requireInside(root, source.file, 'localeSources.file');
  for (const source of englishLocaleSourceMetadata) requireInside(root, source.file, 'englishLocaleSources.file');
  const englishFiles = new Set();
  for (const source of englishLocaleSourceMetadata) {
    if (englishFiles.has(source.file)) throw new Error(`englishLocaleSources 不允许重复文件: ${source.file}`);
    englishFiles.add(source.file);
  }
  for (const evidence of raw.browser?.localeSetup?.sourceEvidence ?? []) {
    if (!evidence?.file) continue;
    const evidenceFile = await canonicalPath(absolute(root, evidence.file));
    requireInside(root, evidenceFile, 'localeSetup.sourceEvidence.file');
    const text = await fs.readFile(evidenceFile, 'utf8');
    if (evidence.line !== undefined) {
      const line = Number(evidence.line);
      if (!Number.isInteger(line) || line < 1 || line > text.split(/\r?\n/).length) throw new Error(`localeSetup.sourceEvidence.line 超出文件范围: ${evidence.file}:${evidence.line}`);
    }
    if (evidence.expression && !text.includes(String(evidence.expression))) {
      throw new Error(`localeSetup.sourceEvidence.expression 未在源码中找到: ${evidence.file}`);
    }
  }
  if (raw.browser?.executablePath && !path.isAbsolute(raw.browser.executablePath)) throw new Error('browser.executablePath 必须是绝对路径');
  if (raw.discovery?.networkPolicy && !['mocked-api-only', 'allow-same-origin'].includes(raw.discovery.networkPolicy)) {
    throw new Error('discovery.networkPolicy 仅支持 mocked-api-only 或 allow-same-origin');
  }
  if (raw.discovery?.routes && !Array.isArray(raw.discovery.routes)) throw new Error('discovery.routes 必须是数组');
  if (raw.discovery?.routeParams && (typeof raw.discovery.routeParams !== 'object' || Array.isArray(raw.discovery.routeParams))) throw new Error('discovery.routeParams 必须是对象');
  if (raw.discovery?.blockedActionPattern) { try { new RegExp(raw.discovery.blockedActionPattern, 'i'); } catch { throw new Error('discovery.blockedActionPattern 不是有效正则'); } }
  const discoveryRoutes = (raw.discovery?.routes ?? []).map((route, index) => {
    const value = typeof route === 'string' ? { route } : route;
    if (!value || typeof value !== 'object' || typeof value.route !== 'string' || !value.route.startsWith('/')) throw new Error(`discovery.routes[${index}] 缺少以 / 开头的 route`);
    return value;
  });
  const storageState = raw.browser?.storageState ? await canonicalPath(absolute(tempDir, raw.browser.storageState)) : undefined;
  if (storageState) requireInside(tempDir, storageState, 'browser.storageState');

  return {
    ...raw,
    projectRoot: root,
    outputRoot,
    tempDir,
    chineseLocale,
    localeSources,
    englishLocaleSources,
    englishLocaleSourceMetadata,
    englishLocaleSourceFiles: englishLocaleSourceMetadata.map(source => source.file),
    englishLocaleAccess: requireEnglishLocales ? 'import-only' : 'forbidden',
    sourceGlobs: raw.sourceGlobs ?? ['src/**/*.vue', 'src/**/*.ts', 'src/**/*.js', 'src/**/*.tsx', 'src/**/*.jsx'],
    routerGlobs: raw.routerGlobs ?? ['src/router/**/*.ts', 'src/router/**/*.js', 'src/router/**/*.tsx', 'src/router/**/*.jsx'],
    entryGlobs: raw.entryGlobs ?? ['src/main.ts', 'src/main.js', 'src/main.tsx', 'src/main.jsx', 'src/App.vue', 'src/App.tsx', 'src/App.jsx', 'src/router/**/*.ts', 'src/router/**/*.js'],
    productionExcludeGlobs: raw.productionExcludeGlobs ?? ['**/*.test.*', '**/*.spec.*', '**/*.stories.*', '**/__tests__/**', '**/__mocks__/**', '**/fixtures/**', '**/mocks/**', '**/examples/**'],
    mockGlobs: raw.mockGlobs ?? ['src/**/__mocks__/**/*.json', 'src/**/*.mock.json', 'src/mocks/**/*.json', 'src/fixtures/**/*.json'],
    taskOutputDir,
    screenshotDir,
    workDir,
    keyOverrides: raw.keyOverrides ?? {},
    pageEntries: raw.pageEntries ?? {},
    discovery: {
      routes: discoveryRoutes,
      routeParams: raw.discovery?.routeParams ?? {},
      defaultRouteParam: raw.discovery?.defaultRouteParam ?? '__i18n__',
      maxDepth: Math.floor(boundedNumber(raw.discovery?.maxDepth, 3, 0, 8, 'discovery.maxDepth')),
      maxStatesPerRoute: Math.floor(boundedNumber(raw.discovery?.maxStatesPerRoute, 50, 1, 500, 'discovery.maxStatesPerRoute')),
      maxActionsPerState: Math.floor(boundedNumber(raw.discovery?.maxActionsPerState, 20, 1, 100, 'discovery.maxActionsPerState')),
      maxRuntimeMs: Math.floor(boundedNumber(raw.discovery?.maxRuntimeMs, 45000, 5000, 300000, 'discovery.maxRuntimeMs')),
      settleMs: boundedNumber(raw.discovery?.settleMs, 300, 0, 5000, 'discovery.settleMs'),
      networkPolicy: raw.discovery?.networkPolicy ?? 'mocked-api-only',
      blockedActionPattern: raw.discovery?.blockedActionPattern ?? '删除|移除|注销|退出|停用|禁用|发布|提交|确认支付|delete|remove|logout|disable|publish|pay'
    },
    browser: {
      channel: raw.browser?.channel === null ? undefined : (raw.browser?.channel ?? 'chrome'),
      executablePath: raw.browser?.executablePath,
      headless: raw.browser?.headless ?? true,
      viewport: raw.browser?.viewport ?? { width: 1440, height: 900 },
      storageState,
      timeoutMs: raw.browser?.timeoutMs ?? 15000,
      ignoreHTTPSErrors: raw.browser?.ignoreHTTPSErrors ?? false,
      reuseScreenshots: raw.browser?.reuseScreenshots ?? false,
      localeSetup: raw.browser?.localeSetup ?? null
    }
  };
}
