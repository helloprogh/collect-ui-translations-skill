import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildTaskFromPlan, executePlan, validatePlanFile } from './planning.mjs';
import { discoverRuntimePaths } from './runtime-discovery.mjs';
import { canonicalPath, exists, requireInside, safeName } from './shared.mjs';

const SCHEMA_VERSION = 3;

function digest(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

async function readJson(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const token = `${process.pid}-${crypto.randomUUID()}`; const temporary = `${file}.${token}.tmp`; const backup = `${file}.${token}.bak`;
  await fs.writeFile(temporary, JSON.stringify(value, null, 2));
  const existed = await exists(file);
  try {
    if (existed) await fs.rename(file, backup);
    await fs.rename(temporary, file);
    if (existed) await fs.rm(backup, { force: true });
  } catch (error) {
    if (await exists(backup)) await fs.rename(backup, file).catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return file;
}

function configFingerprint(config) {
  return digest({ projectRoot: config.projectRoot, baseUrl: config.baseUrl, localeSetup: config.browser.localeSetup });
}

function staticAnalysis(item) {
  return { keyPath: item.keyPath, chinese: item.chinese, deprecationReason: item.deprecationReason,
    references: (item.references ?? []).map(reference => ({ file: reference.file, line: reference.line, column: reference.column,
      componentDependencyPath: reference.componentDependencyPath ?? [], routes: reference.routes ?? [], context: reference.context })) };
}

function newCheckpoint(taskKeys, taskKeysFile, fingerprint) {
  return { schemaVersion: SCHEMA_VERSION, mode: 'one-key-at-a-time', taskId: taskKeys.taskId, taskKeysFile,
    projectFingerprint: taskKeys.projectFingerprint, configFingerprint: fingerprint, completedKeys: [], initialAttemptedKeys: [], retryAttemptedKeys: [],
    deferred: [], items: [], scenarios: [], results: [],
    chineseLocaleFingerprint: null, updatedAt: new Date().toISOString() };
}

async function loadCheckpoint(file, taskKeys, taskKeysFile, fingerprint) {
  if (!await exists(file)) return newCheckpoint(taskKeys, taskKeysFile, fingerprint);
  const checkpoint = await readJson(file);
  if (checkpoint.schemaVersion !== SCHEMA_VERSION || checkpoint.mode !== 'one-key-at-a-time' || checkpoint.taskId !== taskKeys.taskId
    || checkpoint.projectFingerprint !== taskKeys.projectFingerprint || checkpoint.configFingerprint !== fingerprint) {
    return newCheckpoint(taskKeys, taskKeysFile, fingerprint);
  }
  checkpoint.initialAttemptedKeys ??= [...checkpoint.completedKeys]; checkpoint.retryAttemptedKeys ??= []; checkpoint.deferred ??= [];
  return checkpoint;
}

function appendScenario(checkpoint, scenario) {
  const existing = checkpoint.scenarios.find(item => item.canonicalId === scenario.canonicalId);
  if (existing && JSON.stringify(existing) !== JSON.stringify(scenario)) throw new Error(`场景摘要冲突: ${scenario.canonicalId}`);
  if (!existing) checkpoint.scenarios.push(scenario);
}

function markAttempt(checkpoint, keyPath, phase) {
  const field = phase === 'initial' ? 'initialAttemptedKeys' : 'retryAttemptedKeys';
  if (!checkpoint[field].includes(keyPath)) checkpoint[field].push(keyPath);
}

function defer(checkpoint, current, phase, detail) {
  markAttempt(checkpoint, current.keyPath, phase);
  const record = checkpoint.deferred.find(item => item.keyPath === current.keyPath) ?? { keyPath: current.keyPath, attempts: [] };
  if (!checkpoint.deferred.some(item => item.keyPath === current.keyPath)) checkpoint.deferred.push(record);
  record.attempts.push({ phase, at: new Date().toISOString(), ...detail });
}

async function saveCheckpoint(file, checkpoint) {
  checkpoint.updatedAt = new Date().toISOString(); await writeJson(file, checkpoint);
}

async function unresolvedSummary(config, args, taskKeys, checkpoint, checkpointFile) {
  const unresolved = checkpoint.deferred.filter(item => !checkpoint.completedKeys.includes(item.keyPath));
  const output = path.join(config.workDir, 'sequential', `${safeName(taskKeys.taskId)}-unresolved-after-retry.json`);
  await writeJson(output, { schemaVersion: SCHEMA_VERSION, taskId: taskKeys.taskId, generatedAt: new Date().toISOString(),
    policy: 'initial-pass-then-one-retry', unresolved });
  for (const unresolvedItem of unresolved) {
    const source = taskKeys.items.find(item => item.keyPath === unresolvedItem.keyPath);
    checkpoint.items.push({ ...source, status: 'manual-screenshot-required', manualScreenshot: { required: true, attempts: unresolvedItem.attempts } });
    checkpoint.results.push({ keyPath: source.keyPath, status: 'manual-screenshot-required', attempts: unresolvedItem.attempts });
    checkpoint.completedKeys.push(source.keyPath);
  }
  await saveCheckpoint(checkpointFile, checkpoint);
  return { status: 'complete-with-manual-screenshots', completedAll: true, processingComplete: true, manualScreenshotsRequired: unresolved.length,
    unresolvedReport: output, checkpoint: checkpointFile, ...(await finalize(config, args, taskKeys, checkpoint, checkpointFile)) };
}

async function finalize(config, args, taskKeys, checkpoint, checkpointFile) {
  const itemByKey = new Map(checkpoint.items.map(item => [item.keyPath, item]));
  const resultByKey = new Map(checkpoint.results.map(item => [item.keyPath, item]));
  const items = taskKeys.items.map(item => itemByKey.get(item.keyPath));
  const results = taskKeys.items.map(item => resultByKey.get(item.keyPath));
  if (items.some(item => !item) || results.some(item => !item)) throw new Error('逐条处理检查点没有覆盖任务全部词条');
  const planFile = path.join(config.workDir, 'plans', `${taskKeys.taskId}-sequential-capture-plan.json`);
  const reportFile = path.join(config.workDir, 'reports', `${taskKeys.taskId}-sequential-capture-report.json`);
  const plan = { schemaVersion: SCHEMA_VERSION, runId: `${taskKeys.taskId}-sequential`, taskId: taskKeys.taskId,
    projectFingerprint: taskKeys.projectFingerprint, generatedAt: new Date().toISOString(), proofPolicy: 'runtime-only',
    processingMode: 'one-key-at-a-time', items, scenarios: checkpoint.scenarios, blockers: [] };
  await writeJson(planFile, plan); await validatePlanFile(planFile);
  const report = { schemaVersion: SCHEMA_VERSION, planFile, taskId: taskKeys.taskId,
    chineseLocaleFingerprint: checkpoint.chineseLocaleFingerprint, generatedAt: new Date().toISOString(), results,
    summary: { total: results.length, success: results.filter(item => item.status === 'success').length,
      failed: results.filter(item => item.status === 'failed').length, deprecated: results.filter(item => item.status === 'deprecated').length,
      manualScreenshotsRequired: results.filter(item => item.status === 'manual-screenshot-required').length } };
  await writeJson(reportFile, report);
  const built = await buildTaskFromPlan(config, { plan: planFile, report: reportFile, task: args.task ?? taskKeys.taskId });
  return { ...built, plan: planFile, report: reportFile, checkpoint: checkpointFile };
}

export async function processNextTaskKey(config, args) {
  if (!args['task-keys']) throw new Error('--task-keys is required');
  const taskKeysFile = await canonicalPath(args['task-keys']); requireInside(config.tempDir, taskKeysFile, '--task-keys');
  const taskKeys = await readJson(taskKeysFile);
  if (taskKeys.schemaVersion !== SCHEMA_VERSION || !Array.isArray(taskKeys.items)) throw new Error('task-keys schema invalid');
  const fingerprint = configFingerprint(config); const checkpointFile = path.join(config.workDir, 'sequential', `${safeName(taskKeys.taskId)}-checkpoint.json`);
  const checkpoint = await loadCheckpoint(checkpointFile, taskKeys, taskKeysFile, fingerprint);
  const completed = new Set(checkpoint.completedKeys); const initialAttempted = new Set(checkpoint.initialAttemptedKeys);
  const retryAttempted = new Set(checkpoint.retryAttemptedKeys);
  let phase = 'initial'; let current = taskKeys.items.find(item => !initialAttempted.has(item.keyPath));
  if (!current) {
    phase = 'retry'; const deferredKeys = new Set(checkpoint.deferred.map(item => item.keyPath));
    current = taskKeys.items.find(item => deferredKeys.has(item.keyPath) && !completed.has(item.keyPath) && !retryAttempted.has(item.keyPath));
  }
  if (!current) {
    if (completed.size === taskKeys.items.length) return { status: 'complete', completedAll: true, processingPhase: 'complete',
      ...(await finalize(config, args, taskKeys, checkpoint, checkpointFile)) };
    return unresolvedSummary(config, args, taskKeys, checkpoint, checkpointFile);
  }

  const position = taskKeys.items.findIndex(item => item.keyPath === current.keyPath) + 1;
  const analysis = staticAnalysis(current);
  if (current.status === 'deprecated') {
    checkpoint.items.push(current); checkpoint.results.push({ keyPath: current.keyPath, status: 'deprecated' }); checkpoint.completedKeys.push(current.keyPath);
    markAttempt(checkpoint, current.keyPath, phase); await saveCheckpoint(checkpointFile, checkpoint);
    const remaining = taskKeys.items.length - checkpoint.completedKeys.length;
    if (!remaining) return { status: 'complete', completedAll: true, position, total: taskKeys.items.length, keyPath: current.keyPath,
      staticAnalysis: analysis, ...(await finalize(config, args, taskKeys, checkpoint, checkpointFile)) };
    return { status: 'deprecated', completedAll: false, processingPhase: phase, position, total: taskKeys.items.length, remaining, keyPath: current.keyPath,
      deprecationReason: current.deprecationReason, staticAnalysis: analysis, checkpoint: checkpointFile };
  }

  try {
    const discovery = await discoverRuntimePaths(config, { ...args, 'task-keys': taskKeysFile, 'key-path': current.keyPath,
      run: `${safeName(taskKeys.taskId)}-${String(position).padStart(4, '0')}-${safeName(current.keyPath)}` });
    const itemPlan = await readJson(discovery.plan);
    if (itemPlan.blockers.length) {
      defer(checkpoint, current, phase, { status: 'blocker', discoveryReport: discovery.report, plan: discovery.plan, blocker: itemPlan.blockers[0] });
      await saveCheckpoint(checkpointFile, checkpoint);
      return { status: 'deferred', completedAll: false, processingPhase: phase, position, total: taskKeys.items.length,
        keyPath: current.keyPath, staticAnalysis: analysis, discoveryReport: discovery.report, plan: discovery.plan,
        blocker: itemPlan.blockers[0], checkpoint: checkpointFile };
    }
    const execution = await executePlan(config, { plan: discovery.plan }); const itemReport = await readJson(execution.output);
    if (itemReport.summary.failed) {
      const failure = itemReport.results.find(item => item.status === 'failed');
      defer(checkpoint, current, phase, { status: 'capture-failed', discoveryReport: discovery.report, plan: discovery.plan,
        report: execution.output, failure }); await saveCheckpoint(checkpointFile, checkpoint);
      return { status: 'deferred', completedAll: false, processingPhase: phase, position, total: taskKeys.items.length,
        keyPath: current.keyPath, staticAnalysis: analysis, discoveryReport: discovery.report, plan: discovery.plan,
        report: execution.output, failure, checkpoint: checkpointFile };
    }

    const item = itemPlan.items[0]; const result = itemReport.results[0];
    checkpoint.items.push(item); checkpoint.results.push(result); checkpoint.completedKeys.push(current.keyPath);
    markAttempt(checkpoint, current.keyPath, phase);
    for (const scenario of itemPlan.scenarios) appendScenario(checkpoint, scenario);
    if (itemReport.chineseLocaleFingerprint) {
      if (checkpoint.chineseLocaleFingerprint && checkpoint.chineseLocaleFingerprint !== itemReport.chineseLocaleFingerprint) throw new Error('逐条处理期间中文策略发生变化');
      checkpoint.chineseLocaleFingerprint = itemReport.chineseLocaleFingerprint;
    }
    await saveCheckpoint(checkpointFile, checkpoint);
    const remaining = taskKeys.items.length - checkpoint.completedKeys.length;
    const itemResult = { status: 'captured', completedAll: false, processingPhase: phase, position, total: taskKeys.items.length, remaining,
      keyPath: current.keyPath, staticAnalysis: analysis, displayPath: item.displayPath, screenshot: result.screenshot,
      discoveryReport: discovery.report, checkpoint: checkpointFile };
    return itemResult;
  } catch (error) {
    defer(checkpoint, current, phase, { status: 'processing-error', error: error.message }); await saveCheckpoint(checkpointFile, checkpoint);
    return { status: 'deferred', completedAll: false, processingPhase: phase, position, total: taskKeys.items.length,
      keyPath: current.keyPath, staticAnalysis: analysis, error: error.message, checkpoint: checkpointFile };
  }
}
