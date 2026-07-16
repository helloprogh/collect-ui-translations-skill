# 配置参考

可复用配置放在项目 `outputRoot` 中，但不能放入 `tempDir`。任务 Excel 成功生成后，脚本会删除整个专用临时目录。

## 路径和语言源

| 字段 | 规则 |
| --- | --- |
| `projectRoot` | 绝对路径。 |
| `outputRoot` | 项目根目录的严格子目录。 |
| `tempDir` | `outputRoot` 的严格子目录，默认 `.ui-translation/.tmp`。 |
| `taskOutputDir` | 位于 `outputRoot`，但不能位于 `tempDir`。 |
| `screenshotDir`、`workDir` | 必须位于 `tempDir`。 |
| `browser.storageState` | 相对路径基于 `tempDir`。 |
| `browser.executablePath` | 非空时必须是绝对路径。 |

`tempDir` 只能由本 Skill 初始化。非空目录没有合法项目绑定标记时，脚本拒绝写入或清理。

语言源示例：

```json
{
  "localeSources": [
    {"file": "src/locales/common/zh-CN.json", "prefix": "common"},
    {"file": "src/locales/editor/zh-CN.yaml", "prefix": "editor"}
  ],
  "englishLocaleSources": [
    {"file": "src/locales/common/en-US.json", "prefix": "common"},
    {"file": "src/locales/editor/en-US.yaml", "prefix": "editor"}
  ]
}
```

前缀必须来自 i18n 挂载代码，不能按文件名猜。任务生成模式只保留英文文件元数据并将访问策略设为 `forbidden`；只有 `import-task` 以 `import-only` 模式读取英文值。

## 静态索引范围

```json
{
  "sourceGlobs": ["src/**/*.vue", "src/**/*.ts", "src/**/*.tsx"],
  "routerGlobs": ["src/router/**/*.ts"],
  "entryGlobs": ["src/main.ts", "src/App.vue", "src/router/**/*.ts"],
  "productionExcludeGlobs": [
    "**/*.test.*", "**/*.spec.*", "**/*.stories.*", "**/__tests__/**",
    "**/__mocks__/**", "**/fixtures/**", "**/mocks/**", "**/examples/**"
  ],
  "mockGlobs": ["src/**/__mocks__/**/*.json", "src/**/*.mock.json", "src/fixtures/**/*.json"]
}
```

索引排除符号链接、依赖目录、构建产物和英文语言源。`entryGlobs` 必须覆盖真实生产启动入口和生产路由入口：当至少找到一个入口时，静态 import / dynamic import 图可用来判定 `code-unreferenced`（所有使用词条的代码均不在图中）；找不到入口时，不做这类失效判断。静态图永远不能产生 `ready`，路由候选仍只用于入口发现。

## 入口和运行时探索

`pageEntries` 是最可靠入口。路由参数会在探索前填充；`actions` 作为每次探索的 `initialActions` 执行。

```json
{
  "pageEntries": {
    "数据源详情": {
      "route": "/datasource/:id",
      "params": {"id": "mock-id"},
      "component": "src/views/datasource/Detail.vue",
      "mocks": [
        {
          "id": "datasource-detail",
          "method": "GET",
          "url": "**/api/datasources/mock-id",
          "status": 200,
          "body": {"id": "mock-id", "name": "测试数据源"},
          "purpose": "让详情页进入稳定已加载状态"
        }
      ],
      "localeVerification": {"text": "数据源详情"},
      "actions": [
        {"type": "waitFor", "selector": "[data-testid='detail']"}
      ]
    }
  },
  "discovery": {
    "networkPolicy": "mocked-api-only",
    "maxDepth": 3,
    "maxStatesPerRoute": 50,
    "maxActionsPerState": 20,
    "maxRuntimeMs": 45000,
    "settleMs": 300,
    "defaultRouteParam": "__i18n__",
    "routeParams": {"tenantId": "mock-tenant"},
    "routes": [
      {"pageName": "设置", "route": "/settings", "localeVerification": {"text": "设置"}}
    ]
  }
}
```

入口优先级为 `pageEntries`、`discovery.routes`、任务 key 的静态路由候选。相同规范化路由只探索一次。

正式计划固定要求 `networkPolicy: mocked-api-only`。`allow-same-origin` 仅可临时诊断，产生的证明不能通过正式计划校验。

探索边界：

- `maxDepth`：从入口初始状态开始最多追加的自动动作数，范围 0–8；
- `maxStatesPerRoute`：每个入口最多重放的动作序列，范围 1–500；
- `maxActionsPerState`：每个状态最多扩展的候选动作，范围 1–100；
- `maxRuntimeMs`：每个词条一次运行时发现的总预算，范围 5000–300000 毫秒，默认 45000；预算耗尽后当前词条进入 deferred，防止不可达状态拖住整个任务；
- `settleMs`：每次操作后的短稳定等待，范围 0–5000；
- `blockedActionPattern`：危险操作标签的正则。默认阻止删除、退出、停用、发布、提交和支付等操作。

无标签控件不会自动点击。自动探索使用隔离测试值填写文本、邮箱、URL、数字、日期等表单控件，并选择第一个安全的非当前选项。复杂编辑器、拖拽、悬停或特定业务值应配置在入口 `actions` 中。

## 重复中文和显式 selector

相同中文可能对应多个 key。没有代码级运行时标记时，脚本无法从 DOM 反推出 key，因此必须显式消歧：

```json
{
  "keyOverrides": {
    "datasource.actions.save": {
      "selector": "button[data-testid='save']",
      "occurrence": 0
    },
    "datasource.form.namePlaceholder": {
      "selector": "input[name='name']",
      "textAttribute": "placeholder"
    }
  }
}
```

`keyOverrides.status` 不参与状态判定。selector 只有在浏览器实际观察到对应中文时才会生成证明。

## 中文设置

正式任务的 `browser.localeSetup` 必须使用 `method: cookie` 和 `value: zh_CN`。`key` 必须是应用源码实际读取的 Cookie 名，并由 `sourceEvidence` 证明；例如项目读取 `x-gde-locale` 时就配置该名称。`options` 可设置 Cookie 的 `path`、`domain`、`secure`、`sameSite` 等属性，但不能覆盖 `name` 或 `value`，也不能同时提供 `url` 和 `domain`。

必须提供 `sourceEvidence` 证明应用会读取所配置名称的 Cookie；证据文件必须位于项目中，行号有效，配置的表达式必须真实存在。运行器在首次导航前写入 Cookie，并通过 `baseUrl` 回读确认 domain/path 生效。页面打开后仍需执行 `verify` 或词条级 `localeVerification`，确认应用实际呈现中文；Cookie 写入成功本身不等于中文界面验证成功。

```json
{
  "browser": {
    "channel": "chrome",
    "headless": true,
    "viewport": {"width": 1440, "height": 900},
    "timeoutMs": 15000,
    "reuseScreenshots": false,
    "localeSetup": {
      "method": "cookie",
      "key": "x-gde-locale",
      "value": "zh_CN",
      "options": {"path": "/", "sameSite": "Lax"},
      "sourceEvidence": [
        {"file": "src/i18n/index.ts", "line": 18, "expression": "getCookie('x-gde-locale')"}
      ],
      "verify": {"selector": "html", "attribute": {"name": "lang", "value": "zh-CN"}}
    }
  }
}
```

`localeVerification` 支持：

- `{"text":"数据源详情"}`；
- `{"selector":"h1","expectedText":"数据源详情"}`；
- `{"selector":"html","attribute":{"name":"lang","value":"zh-CN"}}`；
- `{"all":[...]}`。

文本证据必须包含中文；属性值必须明确表示中文 locale。纯延时不是语言证明。

## Mock

Mock 支持 `method`、`url`、`mode`、`status`、`headers`、`body`、`bodyFile`、`delayMs`、`sequence` 和 `expectedHits`。

`mode` 可为 `fulfill`、`abort`、`delay`。`bodyFile` 相对 `tempDir`，不得指向项目 fixture。每个 Mock 应提供稳定 `id` 和 `purpose`，这样显示路径能准确说明它的作用。

运行时报告的 `configurationGaps.unmockedRequests` 会给出请求方法、URL、请求数据摘要和 Mock 骨架。骨架的空 body 不是有效业务响应；必须从前端响应读取点补最小字段后重新探索。

## 操作

固定执行器支持：`click`、`fill`、`select`、`hover`、`waitFor`、`wait`、`press`。

```json
[
  {"type": "click", "selector": "button[data-testid='open']"},
  {"type": "fill", "selector": "input[name='name']", "value": "测试名称"},
  {"type": "select", "selector": "select[name='type']", "value": "mysql"},
  {"type": "waitFor", "selector": "[role='dialog']"}
]
```

优先使用 test id、明确 id、role/label 或稳定业务属性。避免依赖构建时 class、DOM 深层序号和屏幕坐标。

## 命令

```bash
node "<Skill目录>/scripts/cli.mjs" analyze-i18n --config <config.json>
node "<Skill目录>/scripts/cli.mjs" analyze-page --config <config.json> --page-name "数据源管理"
node "<Skill目录>/scripts/cli.mjs" index-project --config <config.json>
node "<Skill目录>/scripts/cli.mjs" collect-keys --config <config.json> --page-name "数据源管理" --task datasource
node "<Skill目录>/scripts/cli.mjs" collect-keys --config <config.json> --locale-dir src/locales/zh-cn --task all-zh-cn
node "<Skill目录>/scripts/cli.mjs" process-next --config <config.json> --task-keys <task-keys.json> --task datasource
node "<Skill目录>/scripts/cli.mjs" process-all --config <config.json> --task-keys <task-keys.json> --task datasource
node "<Skill目录>/scripts/cli.mjs" discover-paths --config <config.json> --task-keys <task-keys.json> --run datasource-runtime
node "<Skill目录>/scripts/cli.mjs" validate-plan --config <config.json> --plan <capture-plan.json>
node "<Skill目录>/scripts/cli.mjs" execute-plan --config <config.json> --plan <capture-plan.json>
node "<Skill目录>/scripts/cli.mjs" build-task --config <config.json> --plan <capture-plan.json> --report <capture-report.json> --task datasource
node "<Skill目录>/scripts/cli.mjs" import-task --config <config.json> --task-file <completed.xlsx> --dry-run
node "<Skill目录>/scripts/cli.mjs" import-task --config <config.json> --task-file <completed.xlsx>
```
