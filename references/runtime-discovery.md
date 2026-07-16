# 运行时发现与配置补齐协议

## 目标

模型不再生成可达性结论。每个 key 必须独立完成“引用 → 组件 → 依赖链 → 路由 → 显示逻辑 → 浏览器观察 → 重放截图”，完成或记录失败后才处理下一个 key。

## 逐条事务协议

正式命令是 `process-next`。每次调用恰好消费一个队列项并返回该 key 的结果：

- `processingPhase: initial`：第一轮，按任务原顺序逐条处理；
- `status: captured`：运行时观察和重放截图成功；
- `status: deprecated`：只符合静态失效规则；
- `status: deferred`：记录问题并进入待重试队列，下一次调用继续第一轮下一 key；
- `processingPhase: retry`：第一轮结束后，按原顺序重试 deferred key；
- `complete-with-manual-screenshots`：第二轮失败项已转为人工截图标记，Excel 已生成。

`process-all` 只是对相同逐条事务的确定性循环封装，不会并行探索 key，也不会放宽任何证明门槛。常规完整任务优先使用它以减少模型调度开销。

检查点保存已完成 key、第一轮尝试、第二轮尝试、失败详情、单 key plan、截图结果和场景。配置中的路由、Mock、操作或 selector 可以在第二轮前补充，不会清空已经完成的词条；项目、baseUrl 或中文策略变化时必须从头重建证据。

## 单 key 发现输出

`process-next` 内部对当前 key 调用运行时发现，并产生两个文件：

- `runtime-discovery/<run>-report.json`：每个入口的动作序列、状态指纹、实际 URL、被阻断请求、错误和确定性配置缺口；
- `plans/<task>-capture-plan.json`：已经观察到的词条、场景、显示路径、运行时证明和 blockers。

报告中的一次 observation 至少包含：

```json
{
  "keyPath": "datasource.loadFailed",
  "seed": {
    "pageName": "数据源详情",
    "route": "/datasource/mock-id",
    "mocks": [],
    "initialActions": []
  },
  "actions": [
    {"type": "click", "selector": "button[data-testid='details']", "label": "详情"}
  ],
  "match": {
    "selector": "[data-testid='load-error']",
    "occurrence": 0,
    "textAttribute": null,
    "actual": "加载失败"
  },
  "stateFingerprint": "<sha256>",
  "observedUrl": "http://127.0.0.1:5173/datasource/mock-id",
  "blockedRequests": []
}
```

## 证明链

每个 `ready` item 绑定：

- `scenarioCanonicalId`：路由、Mock、动作、显示条件和中文验证的摘要；
- `runtimeProof.actionDigest`：实际探索动作的摘要；
- `runtimeProof.stateFingerprint`：命中时 UI 状态摘要；
- `runtimeProof.observedUrl`：浏览器实际 URL；
- selector、occurrence、textAttribute 和 expectedChineseText；
- 固定 `networkPolicy: mocked-api-only`。

`validate-plan` 会交叉校验这些字段。自然语言 `displayPath` 由脚本从同一 observation 生成，不接受独立手写版本。

## blocker 分类

| 诊断 | 含义 | 允许的修复 |
| --- | --- | --- |
| `duplicate-chinese-needs-selector` | 多个 key 中文相同，DOM 无法反推 key | 给每个 key 配置稳定 selector / occurrence / textAttribute |
| `not-observed` | 已尝试入口和有界状态仍未看到中文 | 检查 route、Mock、初始动作或扩大有界探索参数 |
| `unmocked-api` | 页面请求真实接口，被隔离器阻止 | 从前端读取点构造最小 Mock |
| `unmocked-write` | 页面尝试非只读请求 | 必须显式 Mock；禁止放行真实写请求 |
| `routeFailures` | 入口导航、中文验证或初始动作失败 | 修正完整路由、登录状态、中文设置或入口动作 |
| `capture-failed` | 已发现路径无法稳定重放 | 修复确定性、等待条件或 selector 后重新发现 |
| `processing-error` | 浏览器、配置或执行器出现其他错误 | 记录错误，继续下一 key，第二轮再试 |
| `runtime-budget-exhausted` | 当前 key 达到 `maxRuntimeMs` 仍未观察到目标 | 记录已尝试状态并 deferred；检查 Mock、交互或 selector，禁止无界等待 |

多个页面入口和带初始动作的业务场景按轮次公平探索。每轮每个入口最多重放一个状态，使校验、弹窗、接口分支和空状态不会因首个入口耗尽单词条预算而完全失去执行机会。

运行时命中后会经过短暂稳定窗口再次确认，截图重放也会等待目标元素真正显示预期中文，而不是只等待空的异步容器出现。这对异步表单校验、弹窗和接口反馈尤其重要。

“页面打不开”或“没有观察到”都不是失效证据。唯一的失效证据是完整 key 没有使用，或在已配置且至少命中一个生产入口的静态依赖图中，所有使用该 key 的代码均不被入口引用。

## 模型允许做什么

只有固定报告仍有 blocker 时，模型才能按最小相关范围阅读前端源码并返回配置补丁建议。允许字段：

```json
{
  "pageEntries": {},
  "discovery": {"routes": [], "routeParams": {}},
  "keyOverrides": {},
  "mocks": [],
  "initialActions": []
}
```

补丁必须说明每项来自哪个前端文件、哪一行或哪个表达式，但这些说明只帮助审查配置，不构成运行时证明。

模型禁止：

- 输出或修改 `runtimeProof`；
- 把 item 标记为 `ready`；
- 改写静态索引已经确定的失效结论；
- 手写最终 `displayPath`；
- 使用后端实现或真实接口响应补 Mock；
- 绕过重复中文消歧；
- 因探索预算耗尽降低证据门槛。

应用配置补丁后必须由下一次 `process-next` 在 retry 阶段重新观察。模型的任何建议都不能直接进入最终计划。

## 最小 Mock 补齐

1. 从 `configurationGaps.unmockedRequests` 定位被阻断请求。
2. 从调用处向前端响应解包、类型、转换和渲染条件追踪。
3. 优先复用只读 fixture；否则只加入目标分支访问的字段。
4. 为 Mock 配置稳定 `id`、请求方法、URL、状态、body 和 `purpose`。
5. 重新探索并确认请求被 Mock 命中、目标中文被观察。

Mock 骨架中的 `{}` 只是待补配置，不能作为“模型猜测后即可 ready”的捷径。

## 路径准确性

最终显示路径由脚本生成并与 scenario 一一对应：

- `entryPage` / `entryRoute` 来自实际入口种子；
- `mockSteps` 恰好覆盖场景 Mock；
- `interactionSteps` 与 actions 数量和顺序完全相同；
- `displayCondition.readyWhen` 绑定实际 selector；
- `target.runtimeEvidence` 绑定命中状态指纹和 URL；
- `captureSteps` 固定为 `verify-locale → verify-target-text → highlight → screenshot`。

截图执行器再次从空上下文重放。只有这次重放也通过，词条才成为自动截图行。两轮均失败的词条保留两次失败记录并变为 `manual-screenshot-required` 黄色行，不能冒充自动截图成功，也不能判失效。
