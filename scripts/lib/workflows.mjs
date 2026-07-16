import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanupTempWorkspace, ensureTempWorkspace, loadConfig } from './config.mjs';
import { analyzeI18nStructure, flattenLocale, loadLocaleFile, loadLocaleMap } from './locale.mjs';
import { applyLocaleTranslations } from './locale-write.mjs';
import { buildTaskFromPlan, collectTaskKeys, executePlan, indexProject, validatePlanFile } from './planning.mjs';
import { analyzeKeys, discoverPageKeys, findPageCandidates, resolvePageEntry } from './source-analysis.mjs';
import { discoverRuntimePaths } from './runtime-discovery.mjs';
import { processNextTaskKey } from './sequential-processing.mjs';
import { captureAll, chineseLocaleFingerprint, validateLocaleVerification } from './browser-capture.mjs';
import { addImage, assertTaskWorkbookIsUntranslated, atomicWrite, createWorkbook, HEADERS, rowIsDeprecated, styleDataRow, styleSheet } from './workbook.mjs';
import { absolute, canonicalPath, exists, hash, normalizeRoute, requireInside, safeName } from './shared.mjs';

function assertTaskGenerationEnglishIsolation(config) {
  if (config.englishLocaleAccess !== 'forbidden' || config.englishLocaleSources.length) {
    throw new Error('生成翻译任务时禁止加载英文语言包；英文语言源仅允许 import-task 使用');
  }
}

async function resolveRequest(args, config) {
  if (args['locale-file']) {
    const file = await canonicalPath(absolute(config.projectRoot, args['locale-file']));
    requireInside(config.projectRoot, file, '--locale-file');
    const locale = await loadLocaleFile(file);
    const source = config.localeSources.find(item => path.resolve(item.file) === path.resolve(file));
    if (!source && path.resolve(file) !== path.resolve(config.chineseLocale ?? '')) {
      throw new Error(`语言文件未出现在 localeSources 中。请先分析 i18n 初始化并配置其 key path 前缀: ${file}`);
    }
    const values = flattenLocale(locale, source?.prefix ?? '');
    if (!values.size) throw new Error(`No string leaf entries found in locale file: ${file}`);
    return { keys: [...values.keys()], values, forcedRoute: undefined, mode: 'locale-file' };
  }
  if (args.page || args['page-name']) {
    const values = await loadLocaleMap(config);
    const entry = await resolvePageEntry(config, args['page-name'], args.page);
    const keys = await discoverPageKeys(config, entry.route, values, entry.component);
    return { keys, values, forcedRoute: normalizeRoute(entry.route), pageEntry: entry, mode: 'page' };
  }
  throw new Error('Specify one scope: --page-name <界面名称>, --page <route>, or --locale-file <file>.');
}

export async function createTask(args) {
  const config = await loadConfig(args.config);
  assertTaskGenerationEnglishIsolation(config);
  await ensureTempWorkspace(config);
  const taskName = safeName(args.task ?? new Date().toISOString().replace(/[:.]/g, '-'));
  const request = await resolveRequest(args, config);
  if (!request.keys.length) throw new Error('No key paths supplied');
  const analysis = await analyzeKeys(config, request.keys, request.values, request.forcedRoute, request.pageEntry);
  await fs.mkdir(config.workDir, { recursive: true });
  const artifactPrefix = `${safeName(config.projectName)}-${taskName}`;
  const analysisFile = path.join(config.workDir, `${artifactPrefix}-analysis.json`);
  await fs.writeFile(analysisFile, JSON.stringify(analysis, null, 2));
  const blockers = analysis.filter(item => !['ready', 'deprecated'].includes(item.status));
  if (blockers.length) throw new Error(`create-task 不允许替代逐条运行时证明；${blockers.length} 个有引用词条必须使用 index-project → collect-keys → 重复 process-next 直到 completedAll 流程。诊断文件: ${analysisFile}`);

  const readyItems = analysis.filter(item => item.status === 'ready');
  const localeFingerprint = readyItems.length ? chineseLocaleFingerprint(config) : null;
  for (const item of readyItems) {
    const verification = item.override?.localeVerification ?? config.browser.localeSetup.verify;
    validateLocaleVerification(verification, `${item.keyPath} localeVerification`);
  }
  const screenshotFor = keyPath => path.join(config.screenshotDir, `${hash(`${localeFingerprint}|${keyPath}`)}.png`);
  const needsCapture = [];
  for (const item of readyItems) {
    const screenshot = screenshotFor(item.keyPath);
    item.screenshotFile = screenshot;
    if (!config.browser.reuseScreenshots || !await exists(screenshot)) needsCapture.push(item);
  }
  if (needsCapture.length) await captureAll(config, needsCapture);

  const taskWb = createWorkbook();
  const taskWs = taskWb.addWorksheet('翻译任务');
  taskWs.addRow(HEADERS);
  styleSheet(taskWs);
  const taskStats = { total: analysis.length, pending: 0, deprecated: 0 };
  for (const item of analysis) {
    const deprecated = item.status === 'deprecated';
    if (deprecated) taskStats.deprecated += 1;
    else taskStats.pending += 1;
    const row = taskWs.addRow([
      item.chinese,
      item.chinese,
      deprecated ? (item.deprecationReason === 'code-unreferenced'
        ? '使用该词条的代码未被有效生产入口引用，判定为失效词条'
        : '代码中未找到完整 key 引用，判定为失效词条') : '',
      item.keyPath
    ]).number;
    styleDataRow(taskWs, row, deprecated);
    if (!deprecated) addImage(taskWb, taskWs, screenshotFor(item.keyPath), row);
  }

  const taskFile = path.join(config.taskOutputDir, `${safeName(config.projectName)}-translation-task-${taskName}.xlsx`);
  const screenshotManifest = path.join(config.workDir, `${artifactPrefix}-screenshot-manifest.json`);
  const manifest = {
    schemaVersion: 2,
    projectName: config.projectName,
    taskName,
    mode: request.mode,
    generatedAt: new Date().toISOString(),
    taskStats,
    entries: analysis.map(item => ({
      keyPath: item.keyPath,
      status: item.status,
      deprecationReason: item.deprecationReason ?? null,
      referenceEvidence: item.referenceEvidence ?? [],
      route: item.route ?? null,
      screenshot: item.status === 'ready' ? screenshotFor(item.keyPath) : null
    }))
  };
  await fs.writeFile(screenshotManifest, JSON.stringify(manifest, null, 2));
  assertTaskWorkbookIsUntranslated(taskWs);
  await atomicWrite(taskWb, taskFile);
  await cleanupTempWorkspace(config);
  console.log(JSON.stringify({ taskWorkbook: taskFile, mode: request.mode, rows: request.keys.length, taskStats, temporaryFilesRemoved: true }, null, 2));
}

export async function indexProjectCommand(args) {
  const config = await loadConfig(args.config, { requireLocales: false, requireBaseUrl: false });
  assertTaskGenerationEnglishIsolation(config);
  await ensureTempWorkspace(config);
  console.log(JSON.stringify(await indexProject(config), null, 2));
}

export async function collectKeysCommand(args) {
  const config = await loadConfig(args.config);
  assertTaskGenerationEnglishIsolation(config);
  await ensureTempWorkspace(config);
  console.log(JSON.stringify(await collectTaskKeys(config, args), null, 2));
}

export async function discoverPathsCommand(args) {
  const config = await loadConfig(args.config);
  assertTaskGenerationEnglishIsolation(config);
  await ensureTempWorkspace(config);
  console.log(JSON.stringify(await discoverRuntimePaths(config, args), null, 2));
}

export async function processNextCommand(args) {
  const config = await loadConfig(args.config);
  assertTaskGenerationEnglishIsolation(config);
  await ensureTempWorkspace(config);
  const result = await processNextTaskKey(config, args);
  if (result.completedAll) await cleanupTempWorkspace(config);
  console.log(JSON.stringify({ ...result, ...(result.completedAll ? { temporaryFilesRemoved: true } : {}) }, null, 2));
}

export async function processAllCommand(args) {
  const config = await loadConfig(args.config);
  assertTaskGenerationEnglishIsolation(config);
  await ensureTempWorkspace(config);
  if (!args['task-keys']) throw new Error('--task-keys is required');
  const taskKeysFile = await canonicalPath(args['task-keys']); requireInside(config.tempDir, taskKeysFile, '--task-keys');
  const taskKeys = JSON.parse(await fs.readFile(taskKeysFile, 'utf8'));
  const maxCalls = Math.max(1, (taskKeys.items?.length ?? 0) * 2 + 2); const outcomes = {};
  const startedAt = Date.now();
  for (let call = 1; call <= maxCalls; call += 1) {
    const result = await processNextTaskKey(config, args);
    outcomes[result.status] = (outcomes[result.status] ?? 0) + 1;
    if (result.keyPath) console.error(`[collect-ui-translations] ${result.position}/${result.total} ${result.keyPath}: ${result.status}`);
    if (result.completedAll) {
      await cleanupTempWorkspace(config);
      console.log(JSON.stringify({ ...result, batchMode: true, calls: call, outcomes,
        elapsedMs: Date.now() - startedAt, averageMsPerKey: taskKeys.items?.length ? Math.round((Date.now() - startedAt) / taskKeys.items.length) : 0,
        temporaryFilesRemoved: true }, null, 2));
      return;
    }
  }
  throw new Error(`process-all 超过确定性调用上限 ${maxCalls}，检查点未完成`);
}

export async function validatePlanCommand(args) {
  const config = await loadConfig(args.config, { requireLocales: false, requireBaseUrl: false });
  assertTaskGenerationEnglishIsolation(config);
  if (!args.plan) throw new Error('--plan is required');
  const planFile = await canonicalPath(args.plan); requireInside(config.tempDir, planFile, '--plan');
  console.log(JSON.stringify(await validatePlanFile(planFile), null, 2));
}

export async function executePlanCommand(args) {
  const config = await loadConfig(args.config);
  assertTaskGenerationEnglishIsolation(config);
  await ensureTempWorkspace(config);
  console.log(JSON.stringify(await executePlan(config, args), null, 2));
}

export async function buildTaskCommand(args) {
  const config = await loadConfig(args.config, { requireLocales: false, requireBaseUrl: false });
  assertTaskGenerationEnglishIsolation(config);
  await ensureTempWorkspace(config);
  const result = await buildTaskFromPlan(config, args);
  await cleanupTempWorkspace(config);
  console.log(JSON.stringify({ ...result, temporaryFilesRemoved: true }, null, 2));
}

export async function importTask(args) {
  const config = await loadConfig(args.config, { requireBaseUrl: false, requireEnglishLocales: true });
  if (!args['task-file']) throw new Error('--task-file is required');
  if (!path.isAbsolute(args['task-file'])) throw new Error('--task-file 必须使用绝对路径');
  const taskFile = await canonicalPath(path.normalize(args['task-file']));
  const task = createWorkbook();
  await task.xlsx.readFile(taskFile);
  const ws = task.worksheets[0];
  if (!ws || JSON.stringify(ws.getRow(1).values.slice(1, 5)) !== JSON.stringify(HEADERS)) throw new Error('Task workbook headers do not match');

  const currentChinese = await loadLocaleMap(config);
  const translations = new Map();
  const seen = new Set();
  const incomplete = [];
  for (let row = 2; row <= ws.rowCount; row += 1) {
    const keyPath = ws.getCell(row, 4).text.trim();
    if (!keyPath) continue;
    if (seen.has(keyPath)) throw new Error(`Duplicate key in task workbook: ${keyPath}`);
    seen.add(keyPath);
    if (rowIsDeprecated(ws, row)) continue;
    const chinese = ws.getCell(row, 1).text;
    const english = ws.getCell(row, 2).text;
    if (!currentChinese.has(keyPath)) throw new Error(`回稿 key path 不存在于当前中文语言源: ${keyPath}`);
    if (currentChinese.get(keyPath) !== chinese) throw new Error(`回稿中文与当前语言包不一致，拒绝写入: ${keyPath}`);
    if (!english.trim() || english.trim() === chinese.trim()) {
      incomplete.push(keyPath);
      continue;
    }
    translations.set(keyPath, english);
  }
  if (incomplete.length) throw new Error(`回稿仍有 ${incomplete.length} 个未完成词条，拒绝部分导入: ${incomplete.slice(0, 10).join(', ')}`);
  if (!translations.size) throw new Error('回稿中没有可导入的已翻译词条');
  const result = await applyLocaleTranslations(config.englishLocaleSources, translations, { dryRun: args['dry-run'] === true });
  console.log(JSON.stringify({ taskWorkbook: taskFile, ...result }, null, 2));
}

export async function analyzeI18nCommand(args) {
  const config = await loadConfig(args.config, { requireLocales: false, requireBaseUrl: false });
  await ensureTempWorkspace(config);
  const report = await analyzeI18nStructure(config);
  await fs.mkdir(config.workDir, { recursive: true });
  const output = path.join(config.workDir, 'i18n-analysis.json');
  await fs.writeFile(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ output, localeCandidates: report.candidateLocaleFiles.length, chineseLocaleCandidates: report.candidateChineseLocaleFiles.length, englishLocaleCandidates: report.candidateEnglishLocaleFiles.length, entryCandidates: report.i18nEntryCandidates.length }, null, 2));
}

export async function analyzePageCommand(args) {
  if (!args['page-name']) throw new Error('analyze-page 必须提供 --page-name <界面名称>');
  const config = await loadConfig(args.config, { requireLocales: false, requireBaseUrl: false });
  assertTaskGenerationEnglishIsolation(config);
  await ensureTempWorkspace(config);
  const candidates = await findPageCandidates(config, args['page-name']);
  await fs.mkdir(config.workDir, { recursive: true });
  const output = path.join(config.workDir, `page-analysis-${safeName(args['page-name'])}.json`);
  await fs.writeFile(output, JSON.stringify({ pageName: args['page-name'], candidates, configured: config.pageEntries[args['page-name']] ?? null }, null, 2));
  console.log(JSON.stringify({ output, candidates: candidates.length }, null, 2));
}
