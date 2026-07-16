---
name: collect-ui-translations
description: 根据用户指定的生产界面、中文 i18n 文件或语言包目录生成翻译任务 Excel。正式流程严格逐条处理：取得一个 keypath，搜索其精确引用，定位使用组件，沿静态依赖链找到生产入口与界面路由，分析显示条件和交互，再在首次导航前写入由项目源码确定的中文 Cookie（值为 zh_CN）的隔离浏览器中执行、验证、高亮并截图；当前词条完成或记录失败后才处理下一条。第一轮失败项在全部词条走完后按原顺序重试一次，仍失败则在 Excel 标记需要人工截图。模型只能补充路由参数、最小 Mock、初始操作或 selector，不能直接判定 ready 或失效。生成期间禁止读取英文语言包，英文列只能复制中文；回稿导入时才允许访问英文语言源。
---

# 界面翻译任务：运行时发现、证明、截图与回稿

使用固定流水线“机械索引 → 单 key 引用与依赖链 → 单 key 路由与交互 → 单 key 浏览器验证和截图 → 下一 key → 失败项第二轮 → Excel”。禁止先为全部词条生成模型计划，再统一截图或一次性输出分析结果。

执行前读取 [配置参考](references/configuration.md)。出现 blocker 时再读取 [运行时发现与配置补齐协议](references/runtime-discovery.md)。

## 不可变规则

- 只使用本 Skill 的 `scripts/cli.mjs` 处理索引、探索、截图、Excel 和回稿；不要改用其他表格 Skill。
- 不在业务项目安装依赖；始终调用 Skill 目录中的绝对脚本路径。
- 任务生成阶段不读取、解析或使用 `englishLocaleSources` 内容。英文列固定复制中文。
- 只有用户明确要求导入回稿时才执行 `import-task`，此时才允许读写英文语言源。
- 不请求真实业务数据，不分析后端实现，不允许未 Mock 的写请求。
- 运行时探索不得修改项目源码、语言包、fixture 或共享缓存。
- 中间产物只写入项目内专用 `tempDir`；Excel 原子写入成功后安全删除整个临时目录。
- 不分析动态 key；只接受完整静态字面量 key。
- 不维护累计台账；每次只生成本次任务 Excel。

## 最终状态的证据门槛

词条只允许五类状态：

1. `ready`：必须由 `process-next` 内部的运行时发现产生 `runtimeProof`。证明至少绑定完整路由、操作摘要、状态指纹、实际 URL、目标 selector、中文、文本属性和网络隔离策略。
2. `deprecated / no-reference`：静态索引在有效生产源码中没有找到完整 key 引用。
3. `deprecated / code-unreferenced`：存在完整 key 引用，但所有使用该 key 的代码文件都无法从已配置的有效生产入口经静态 import / dynamic import 图抵达。
4. `runtime-unresolved`：使用该 key 的代码存在有效入口引用，但没有观察到，或入口、Mock、交互、中文验证、selector 存在缺口。这是 blocker，不能进入 Excel。
5. `manual-screenshot-required`：同一词条在第一轮和第二轮都无法自动完成。它不是失效词条；Excel 保留中文、英文占位和 keypath，并用黄色行要求用户人工补截图。

失效只由上述两条静态规则判定，不依赖模型。第二条只有 `entryGlobs` 找到至少一个有效生产入口时才生效；入口配置不完整、页面失败或运行时探索失败都不能标记失效。禁止模型或手写 JSON 直接把词条标为 `ready`。`all-references-unreachable` 不再是合法原因。

## 用户输入

用户只需指定一种范围：

- 界面名称；
- 一个中文 i18n JSON/YAML 文件。
- 一个包含多个已配置中文语言源的目录。

不要要求用户整理 key、路由、selector 或 Mock。先执行工程化发现；只有诊断报告无法自动补齐且仓库源码也无法确定时，才询问最小必要信息。

## 固定流水线

### 1. 建立项目配置

```bash
node "<Skill目录>/scripts/cli.mjs" analyze-i18n --config <项目配置>
```

从源码确认中文语言源及前缀、英文源的路径及前缀、i18n 初始化、生产入口、路由文件和排除目录。任务生成只登记英文文件元数据，不读取翻译内容。

`browser.localeSetup` 固定为 `method: cookie`、`value: zh_CN`；`key` 必须来自应用实际读取的 Cookie 名，并保留真实源码证据。运行器必须在首次导航前写入 Cookie，并确认它对 `baseUrl` 的 domain/path 实际生效；导航后还必须用可见中文或明确的中文语言属性二次验证。任何其他设置方式都不允许进入正式任务。

### 2. 建立一次性静态索引

```bash
node "<Skill目录>/scripts/cli.mjs" index-project --config <项目配置>
```

索引生成项目指纹、生产文件摘要、完整 key 倒排引用、路由候选和已有 Mock 候选。后续阶段复用索引，不为每个 key 重扫项目。

静态图不能产生 `ready`；但在入口图完整时，它可确定“使用该 key 的代码不被任何生产入口引用”，此时词条按 `code-unreferenced` 标红。图不完整时只作为入口种子提示，不作失效结论。

### 3. 收集本次任务 key

按界面：

```bash
node "<Skill目录>/scripts/cli.mjs" collect-keys --config <配置> --page-name "数据源管理" --task datasource
```

按中文词条文件：

```bash
node "<Skill目录>/scripts/cli.mjs" collect-keys --config <配置> --locale-file src/locales/datasource/zh-CN.json --task datasource
```

按语言包目录（目录内多个 JSON/YAML 必须用这条命令一次性收集，禁止用同一 task 并行或重复调用 `collect-keys`）：

```bash
node "<Skill目录>/scripts/cli.mjs" collect-keys --config <配置> --locale-dir src/locales/zh-cn --task all-zh-cn
```

无完整生产引用的 key 标记 `no-reference`；所有使用位置均不被有效入口引用的 key 标记 `code-unreferenced`；其余 key 全部等待运行时证明。

### 4. 正式逐条处理

确保 `baseUrl` 指向可访问的前端应用。常规执行优先使用 `process-all`；它内部仍严格逐 key 事务处理，但避免模型为每个 key 重复调度：

```bash
node "<Skill目录>/scripts/cli.mjs" process-all --config <配置> --task-keys <task-keys.json> --task datasource
```

诊断或需要在两次调用间补配置时，才每次只运行一次 `process-next`：

```bash
node "<Skill目录>/scripts/cli.mjs" process-next --config <配置> --task-keys <task-keys.json> --task datasource
```

一次调用只处理一个 key，固定顺序为：

1. 从任务列表取得当前 keypath；
2. 在机械索引中读取该 keypath 的精确使用位置；
3. 确认使用该 key 的组件及源码上下文；
4. 读取 `componentDependencyPath`，从生产入口沿 import / dynamic import 链抵达组件；
5. 结合组件对应的路由候选和 `pageEntries` 得到完整界面路由；
6. 根据组件显示条件、可见控件和被阻断请求，确定必要 Mock、点击、输入、选择或等待动作；
7. 在隔离浏览器中抵达目标中文，生成运行时证明；
8. 从干净上下文重放相同路径，验证中文、定位目标、高亮并截取完整界面；
9. 写入检查点并返回该词条的依赖链、显示路径和截图结果，然后才允许调用下一次 `process-next`。

协调者必须在每次调用后报告该 key 的结果，再调用下一次。不得在后台预先处理剩余 key。

`process-all` 是上述协调循环的确定性脚本实现；为命令配置足够覆盖全部词条的外层超时，不要因终端等待而在后台重复启动第二份任务。

运行时固定边界：

- 从 `pageEntries`、`discovery.routes` 和静态路由候选构造完整入口；动态参数使用显式参数或隔离测试值填充。
- 每条动作序列都从新的浏览器上下文重放，首次导航前写入并验证配置的中文 Cookie（例如 `x-gde-locale=zh_CN`）。
- 阻止 Service Worker、WebSocket、跨域请求、未配置的 XHR/fetch 和所有未 Mock 的非只读请求。
- 先安装配置的 Mock，再执行页面初始操作。
- 以有界 BFS 探索按钮、页签、菜单、同源链接、表单输入、选择框、复选框和单选框；跳过无标签控件及删除、发布、支付等危险操作。
- 用 URL、可见叶子文本和弹窗数量生成状态指纹并去重。
- 每个 key 的自动探索受 `discovery.maxRuntimeMs` 总预算约束；预算耗尽必须记录并 deferred，不能继续无限扩展。
- 在每个状态扫描可见文本以及 `value`、`placeholder`、`aria-label`、`title`。
- 命中中文后生成稳定 selector，记录入口、依赖链、Mock、逐步操作、显示条件和运行时证明。

如果多个 key 的中文完全相同，必须用 `keyOverrides.<key>.selector` 消除歧义；脚本禁止猜测对应关系。

### 5. 失败队列与第二轮

当前 key 出现任何问题时，不停止整个任务，也不立即反复尝试：记录错误、诊断报告和已尝试路径，把 key 放入 deferred 队列，然后下一次 `process-next` 自动处理第一轮的下一个 key。

第一轮所有 key 都完成或记录后，后续 `process-next` 调用自动切换到 `retry` 阶段，按原任务顺序把 deferred key 各重试一次。

优先直接使用报告中的确定性诊断：失败路由、被阻断请求、重复中文、已尝试动作和状态。必要时模型只允许阅读相关前端源码并提出以下配置补丁：

- `pageEntries` / `discovery.routes`；
- 动态 `routeParams`；
- 从前端读取点推导出的最小 Mock 响应；
- 自动探索不适合生成的 `initialActions`；
- 重复中文或不稳定 DOM 的显式 selector。

模型不得输出最终 capture plan，不得写 `runtimeProof`，不得标记 `ready` 或失效。配置补丁只能供当前 key 或第二轮重试使用；只有新的浏览器观察才能解除问题。

### 6. 第二轮仍失败时人工截图

第二轮仍失败的 key 自动转换为 `manual-screenshot-required`，不能转换为失效。Excel 截图列写入两轮失败摘要和人工处理要求，整行黄色。其他成功或失效词条继续正常生成，不因人工截图项阻断整份 Excel。

### 7. 完成

运行 `process-all`，或持续调用 `process-next` 直到返回 `completedAll: true`。最后一次调用自动合并已逐条完成的证明和截图并生成 Excel；不需要再手工执行全量分析、截图或合并命令。

Excel 固定四列：`中文`、`英文`、`界面截图（提供完整界面，标记待翻译词条）`、`词条key path`。

- 普通词条必须有完整界面高亮截图；
- 英文列必须逐行等于中文列；
- `no-reference` 或 `code-unreferenced` 行整行红色，并分别写明无 key 引用或使用代码未被生产入口引用；
- `manual-screenshot-required` 行整行黄色，截图列保留失败摘要并要求用户人工补充截图；
- 成功写出 Excel 后清理 `tempDir`，任务 Excel 与项目配置保留。

`discover-paths`、`validate-plan`、`execute-plan` 和 `build-task` 仅用于诊断或恢复；正式任务使用 `process-next`。`create-task` 是兼容命令，遇到任何有引用词条都会拒绝。

## Mock 原则

- 优先复用项目已有只读 Mock/fixture，其次使用配置中的场景 Mock。
- 报告会列出被阻断请求并生成 Mock 骨架，但响应 body 不能凭空猜；只从前端实际读取、转换和分支判断处补最小字段。
- 所有非 GET/HEAD/OPTIONS 请求必须被 Mock，否则探索器直接阻断。
- 多接口页面只补抵达目标状态所需的依赖闭包。
- Mock 必须有稳定 `id` 和 `purpose`，并可配置命中次数断言。

## 中文与截图

- Cookie、Storage、Query、Header 或浏览器语言只能选择一种真实设置方式。
- 每个入口必须有可验证的 `localeVerification`；纯等待或英文文本无效。
- 目标中文支持占位符稳定片段匹配，也支持属性词条。
- 正式运行时任务始终从干净上下文重放并重新截图，不复用旧截图；文件名仍绑定项目、场景、中文策略和 key 指纹。

## 回稿导入

先验证：

```bash
node "<Skill目录>/scripts/cli.mjs" import-task --config <配置> --task-file <完成的.xlsx> --dry-run
```

验证成功后移除 `--dry-run`。这是唯一允许访问英文语言包的阶段。重复 key、未知 key、空英文、中文已变化、普通行英文仍等于中文或目标前缀不唯一时，整次导入停止；多个英文文件事务发布，失败回滚。

## 安装与运行

保持目录完整并安装到项目外的个人 Skills 目录，目录名使用 `collect-ui-translations`。在 Skill 目录执行一次 `npm ci --omit=dev`；可设置 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` 并使用本机 Chrome。不要从业务项目根目录运行 npm 安装。
