#!/usr/bin/env node
import { parseArgs } from './lib/shared.mjs';
import { analyzeI18nCommand, analyzePageCommand, buildTaskCommand, collectKeysCommand, createTask, discoverPathsCommand, executePlanCommand, importTask, indexProjectCommand, processAllCommand, processNextCommand, validatePlanCommand } from './lib/workflows.mjs';

const args = parseArgs(process.argv.slice(2));

try {
  if (args.command === 'create-task') await createTask(args);
  else if (args.command === 'index-project') await indexProjectCommand(args);
  else if (args.command === 'collect-keys') await collectKeysCommand(args);
  else if (args.command === 'discover-paths') await discoverPathsCommand(args);
  else if (args.command === 'process-next') await processNextCommand(args);
  else if (args.command === 'process-all') await processAllCommand(args);
  else if (args.command === 'validate-plan') await validatePlanCommand(args);
  else if (args.command === 'execute-plan') await executePlanCommand(args);
  else if (args.command === 'build-task') await buildTaskCommand(args);
  else if (args.command === 'import-task') await importTask(args);
  else if (args.command === 'analyze-i18n') await analyzeI18nCommand(args);
  else if (args.command === 'analyze-page') await analyzePageCommand(args);
  else throw new Error('Usage: cli.mjs <analyze-i18n|analyze-page|index-project|collect-keys|process-next|process-all|discover-paths|validate-plan|execute-plan|build-task|create-task|import-task> [options]');
} catch (error) {
  console.error(error.stack ?? String(error));
  process.exitCode = 1;
}
