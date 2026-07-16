# collect-ui-translations-skill

面向 Claude Code 的界面国际化词条收集 Skill。它会从中文 i18n 文件建立静态索引，逐词条在隔离浏览器中发现真实显示路径、验证中文界面、高亮截图，并生成翻译任务 Excel。

## 主要能力

- 支持按界面、单个语言文件或语言包目录收集词条。
- 沿生产入口、组件依赖和路由定位词条对应界面。
- 支持表单输入、必填与字符校验、弹窗、下拉选项和接口 Mock 场景。
- 首次导航前根据项目源码写入中文 Cookie，并再次验证中文界面。
- 阻止跨域请求、未 Mock 的接口和写请求，避免访问真实业务数据。
- 每个词条从干净浏览器上下文重放、验证、高亮并截取完整界面。
- 自动执行失败项第二轮重试；仍失败的词条在 Excel 中标记为人工截图。
- 支持校验并导入翻译回稿。

## 环境要求

- Node.js 20 或更高版本
- 本机已安装 Chrome 或 Edge，或已安装 Playwright Chromium
- Claude Code

## 安装

将仓库克隆到 Claude Code 的个人 Skills 目录，并安装运行依赖：

```bash
git clone git@github.com:helloprogh/collect-ui-translations-skill.git ~/.claude/skills/collect-ui-translations
cd ~/.claude/skills/collect-ui-translations
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev
```

如需使用 Playwright 自带 Chromium，请移除 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`。

## 使用

1. 复制 [`assets/project-config.example.json`](assets/project-config.example.json) 到业务项目并按实际源码配置。
2. 在 Claude Code 中要求使用 `collect-ui-translations` Skill，并指定界面、中文语言文件或中文语言包目录。
3. Skill 会按照 [`SKILL.md`](SKILL.md) 中的固定流水线生成 Excel。

也可以直接运行底层命令：

```bash
node scripts/cli.mjs analyze-i18n --config <config.json>
node scripts/cli.mjs index-project --config <config.json>
node scripts/cli.mjs collect-keys --config <config.json> --locale-dir <zh-locale-dir> --task <task-name>
node scripts/cli.mjs process-all --config <config.json> --task-keys <task-keys.json> --task <task-name>
```

配置字段和运行时诊断方式参见：

- [`references/configuration.md`](references/configuration.md)
- [`references/runtime-discovery.md`](references/runtime-discovery.md)

## 验证

```bash
npm test
```

当前版本：`8.1.7`。
