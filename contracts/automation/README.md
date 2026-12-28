# 自动化公共合同 v1

工作台与执行后端的共同依赖。只包含数据结构、运行时结构校验和接口类型，不引用工作台页面、PinK 或 Creator 源码。

## 构建

```sh
npm ci
npm run build
```

发布或安装时提供 `package.json`、`dist/` 及声明的依赖。消费者可以使用已经构建的包，无需执行器源码。

## 接入包

插件目录包含一个 `qa-plugin.json`：

```json
{ "id": "my-plugin", "entry": "dist/plugin/index.js" }
```

入口导出 `createPlugin(context)`，返回 `AutomationPlugin`。上下文包含插件专属数据目录、输出目录和可选 Node 程序路径。插件由桌面宿主加载，必须来自可信来源；工作台不会加载插件提供的 React 页面。

| 接口                                      | 责任                                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `describe()`                              | 插件身份、链路、目标输入 schema、用例描述和开放参数                                                                            |
| `prepareCases({chainId, target})`（可选） | 从指定目标准备完整用例目录，返回 `status`、`definitions`、逐目标 `diagnostics` 和可选的 `actualTarget`。准备阶段提交零笔构建。 |
| `preview(request)`                        | 校验本轮选择，返回计划、实际范围、提交数量、受阻原因及是否允许开始                                                             |
| `start(previewId)`                        | 使用已确认计划创建任务；负责输入与计划的一致性                                                                                 |
| `list()` / `detail(taskId)`               | 提供任务状态、分项结果、日志与归档数据                                                                                         |
| `stop(taskId)`                            | 请求停止，由后端决定安全收尾边界并上报状态                                                                                     |
| `shutdown()`                              | 完成本插件的停止与归档；不得把窗口退出直接记为测试通过                                                                         |

链路的 `selectionMode` 有两种：`cases` 表示 QA 显式选择成员；`target` 表示按所选目标在宿主就绪后展开范围。未知的展开数和提交数用 `null` 表达，不能填成零。

## 用例与集合

`CaseDefinition` 提供标题、说明、操作与预期、参数 schema、建议测试输入和适用平台。建议输入不表示产品默认配置。

可选的 `fieldGroups: Array<{ title: string, fieldIds: string[] }>` 指定顶层字段的展示标题和顺序。`fieldIds` 使用 `parameters.properties` 中的完整键。组外字段仍可选入和编辑。选值统一保存在成员的 `parameters` 中，分组只影响展示。

`Collection` 保存成员引用与本次参数，不是新的基础用例。后端决定怎样将成员合并到执行实例；PinK 的字段集合在每个平台共用一次构建。工作台不根据步骤名计算提交数量。

### 显式执行组合

链路可声明 `supportsExecutionGroups: true`。`CaseDefinition.groupScopes?: [{id,title}]` 供插件描述可组合范围；插件在预览时校验业务组合是否合法。`fieldGroups` 只控制参数排版。

未编组集合继续使用 `cases`。显式编组时，`cases` 为空，`groups` 保存有序的 `{groupId,title,scopeId?,members}`。每个组的 `members` 存放有序的原成员对象（`instanceId,caseId,caseRevision?,parameters`）。同一个成员实例只属于一组；复用同一用例定义的不同实例可以分别配置。调序保留身份，复制生成新的组和成员编号并保留参数，包括显式布尔值 `false`。`collectionMembers(collection)` 可用于遍历两种格式的成员并核对定义快照。

预览的 `groups[]` 按组回报 `groupId,title?,status,reason?,plannedSubmissions`；`items[]` 可带 `groupId` 和 `instanceId` 定位具体诊断。执行器确认可启动的编组计划时，应返回 `expectedItems: [{id,groupId,instanceId,title?}]`，覆盖本次计划需要交代去向的各个成员执行实例。`id` 标识一条具体执行项，一个成员展开到多个目标时可有多个执行项。只给实际已知的预计提交次数，零构建填 `0`，待确认填 `null`。

运行态和归档的 `task.groups[]` 按冻结顺序保存 `groupId,title,status,reason?` 及可选的共享 `checks/nativeTasks/evidence`。`task.items[]` 对应预览中的执行项编号，附组编号和成员实例编号。两组即使用同一平台和参数，也应把进度、原生任务和证据归到各自的组；插件负责在同路径复跑前留存前一组的必要证据。终态完整性对照确认的计划单独检查，遗漏项不应阻止读取已归档的原始结果。

有显式 `expectedItems` 的归档仍严格核对插件、请求、任务归属与所选用例的定义快照。报错组、报错成员或漏报整项属于结果完整性问题，保留执行器原文并向 QA 指出差异。

个人集合保存来源修订和所用定义。插件更新后内容继续可查看；后端负责拒绝未经重新确认的不匹配修订。

`selectionMode: "cases"` 的链路可以用 `supportsPrepareCases: true` 开放“获取用例”。工作台保存完整定义目录，`parameters.properties` 描述可选字段，`defaults` 只在新建草稿时提供建议。`source: { kind: "prepared", context }` 随定义记录生成来源。QA 可清空所有建议、保存空草稿，随后离线重开继续编辑。

发起预览时，`TaskRequest.definitions` 只附选中动态成员所用的定义，每个成员通过 `caseId` 和 `caseRevision` 对应到唯一快照。参数中不存在某个键表示未选，显式 `false` 保留为布尔值。本轮目标由 `TaskRequest.target` 指定，适用性由执行器在本轮核验。返回结果时，执行项的 `instanceId` 指向集合成员，`id` 标识执行项；同一项下可以分别展示字段检查、原生任务、产物和证据。

### 多目标用例

在 `selectionMode: "cases"` 的链路可用 `caseTargets: {itemsKey, itemIdKey, resultFields?}` 声明有序目标项。Creator 的目标输入为 `target.versionItems`，`versionItemId` 标识每一项。公共字段 `targetItemId` 引用同一个编号，安装版本、工程路径和平台名称仍由插件解释。单目标客户端继续使用原有请求。

一次 `prepareCases({chainId, targetItemId, requestId, target})` 获取一项的目录。响应原样回传两个编号，宿主核对后草稿再按当前目标和请求接收，迟到响应不能覆盖新请求。目录、实际接入状态和执行权分别记录。普通缺项用 `diagnostics` 定位。控制权或收尾不明时，执行器可在准备回报中返回 `dispatchHold: {reason}`，停止新的自动派发；该事实不授予新的操作权。

多目标预览的组带 `targetItemId`，成员继承所属目标。请求使用 `targetDefinitions: [{targetItemId, definitions}]` 提交本次所选快照，和单目标的 `definitions` 互斥。每个目标内部按 `caseId`、`caseRevision` 核对，可与其他目标包含同名但不同修订的用例。版本项顺序优先，同项内沿用组的相对顺序。组、预期执行项、预览明细、实际组和实际执行项都回传 `targetItemId`。构建任务保留 `caseTargets` 描述及按目标项编号回报的现场事实。

新归档使用 `request.targetDefinitions` 核对已选定义，`record.cases` 为一个空数组；旧归档仍使用 `record.cases`。按目标和组关联原生任务及证据，同一原生编号可出现在不同目标。回报的先后顺序不改变归属。宿主发现漏项或串项时保留原始归档及仍可读取的证据。

共享样例位于 `tests/fixtures/case-targets.mjs`。运行 `npm test` 可验证样例和旧单目标合同。

### 启动后发现平台的自动构建

同一条 `build` 链路可以同时声明 `caseTargets` 和 `supportsAutomaticBuild: true`。手工模式仍在预览前提供按项目录和选值。自动模式使用一次 `preview(request)` 和一次 `start(previewId)`。

| 阶段       | 自动模式的数据                                                                                                                                                                                                                                                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 请求       | `target.buildMode = "automatic"`，`versionItems` 按执行顺序排列。整轮的 `defaultTemplate` 默认为 `hello-world`。有新建项时提供 `projectRoot`，每项可覆盖 `template` 或指定已有 `projectPath`。集合使用空 `cases`，省略 `groups`、`definitions` 和 `targetDefinitions`。                                                                         |
| 预览       | 可开始的 `automaticPlan` 确认 `platformScope: "all"`、`groupingRevision` 和有序的 `targets`。每项按 `targetItemId` 关联，`project` 保存生效的模板和预期新路径，或已有工程路径。`selectedCount` 表示版本项数，`resolvedCount` 与 `plannedSubmissions` 均为 `null`，省略手工预览的 `expectedItems`。                                              |
| 建项       | 执行器确认创建后，在首次启动前持久化创建回执，并在 `task.actualTarget.versionItems` 保留 `versionItemId`、`creationReceiptId` 和 `projectPath`。重试时核验原回执。创建结果不明时记录原因并暂停派发。                                                                                                                                            |
| 发现       | `task.discoveries` 每项由 `targetItemId` 标识。尚未发现用 `pending` 和空平台数组表示，完整发现用 `complete`，中断用 `interrupted` 并保留原因及已知平台。终止时仍为 `pending` 的项必须给出原因。平台按 `platformId` 标识，带组和预期执行项。没有可执行组的平台给出结论和原因。                                                                   |
| 登记与归档 | 每项发现完成或中断后，执行器将 `{taskId,requestId,...discovery}` 原子写入任务目录的 `discovery/<targetItemId>.json`，只登记一次，先于该项任何原生提交。组和执行项都回传 `targetItemId` 和 `platformId`。归档保留原请求、规则预览、任务（含发现清单）、日志和产物，`cases: []`。宿主将结果与已登记的清单核对；独立导入的 JSON 可用内嵌清单回看。 |

可运行样例为 `tests/fixtures/automatic-build.mjs` 的 `automaticBuildFixture()`。它覆盖已知失败后继续、现场不明时保留后续项为未派发，以及 GI 首次启动重试时沿用同一创建回执。

## 任务与归档

目标队列由插件在链路描述中声明 `targetQueue: { itemsKey, itemIdKey, resultFields? }`。工作台通过目标 schema 生成有序表单，增项时分配稳定编号，排序保留编号。请求行位于 `target[itemsKey]`，执行器按同一编号回报 `actualTarget[itemsKey]`。任务快照同时保存 `targetQueue` 和展示字段，使插件移除后的结果页仍能逐项回看。准入、串行派发和收尾由插件执行。

插件可声明 `setupActions: [{ id, title, inputSchema }]` 并实现 `setupAction({chainId,actionId,input})`，返回消息及可选的列表 `items: [{title,values}]`。QA 显式选入后才将列表项添加到队列。

正在管理该轮任务的插件可在 `detail(taskId).actions` 返回当下可执行的 `{id,title,targetId?}`，工作台经宿主调用 `taskAction(taskId,{requestId,actionId,targetId?})`。插件须按任务和当前项重新核验动作，处理重复请求。接受请求和处置成功分别由动作应答、后续任务状态表达。动作授权只在活会话有效；归档供回看。整轮停止沿用 `stop(taskId)`。

所有动作携带 `pluginId` 和 `taskId`。请求、计划、任务与归档通过请求身份和链路关联；不同插件可以拥有相同的本地任务编号。

后端必须主动持续写入公共 `task.json` 和 `record.json`，不能依赖界面轮询才能生成最终归档。当前目录约定为 `outputDirectory/<taskId>/`；宿主传给插件的输出目录已按插件隔离。

归档保存当轮请求、用例定义、计划、插件版本、实际目标、分项结果和证据引用。公共文件引用使用相对本轮目录的路径，完整轮次目录移动后仍可读取；单独导出的 JSON 不包含外部证据文件内容。已完成记录直接读取归档，插件移除后仍可回看。未完成记录失去执行器连接后，只能表达上次记录和当前状态待确认。

执行状态、测试结论、结果数据和报告文件可用性分别表达。报告写入失败时保留已有结果和对应错误。人工补查独立创建记录，不修改自动化结论。

## 验证范围与兼容

按执行组或单例核验的链路通过 `supportsGroupVerification` 声明对验证清单的支持。旧链路与旧归档可以没有该字段。新增平台缺少专项判据时，应如实列出未覆盖项，仍可执行可靠的通用检查。

- 对可启动的显式组合，清单在 `preview.groups[].verification`。无编组单目标在 `preview.items[].verification`，用例实例与预览项逐一对应。
- 自动构建在 `automaticPlan` 中冻结 `requiresGroupVerification`。实际平台发现后，每组的 `verification` 随发现检查点写入，先于原生提交。宿主按检查点核对，离线回看继续使用当轮清单。
- 清单内 `checks` 的编号在同一范围内唯一。每项声明标题、是否必需及适用的独立预期。当前构建链路必须包含 `native-build`。可用 `uncovered` 说明尚未覆盖的内容。
- 执行器负责业务比较，回报 `checks` 和相应的 `evidence`。宿主核对所属目标、组合或实例、清单、预期和必要项的实测值，保留有效的 `false` 和 `0`。必要结果缺失、重复、错配或未通过时不能全通过。原归档保留，不能据历史数据取得现场控制权。

### 按平台展开

`supportsPlatformVerification` 适用于按所选平台展开的静态用例，与组级验证能力、自动发现和目标队列分开声明。显式组合和未分组都使用 `preview.expectedItems` 保存每个成员在每个平台上的执行项 ID、成员 ID、平台、可选组及验证清单。宿主按冻结的归属核对，不拆解执行项 ID 推断身份。两个字段和两个适用平台展开为四项，每增加一个相同结构的组合再增加四项。

- 配置模式必须使用 `configuration`，回读并核对恢复结果，不能产生提交或伪造原生证据。受阻报告和无适用项不等于配置验证通过。
- 构建模式使用 `build`，同组同平台共享一次原生任务。检查保留原生状态、参数入队和终态证据，不能跨组或跨平台借用。配置比较可用布尔结论避免复制敏感材料。
- 新宿主对 Creator 构建要求验证清单，保留旧记录读取。跨版本交付先验证实际宿主、执行器及其声明的能力，不能仅靠协议主版本号判断。

修改时同步验证 [契约样例](tests/automatic-build.test.mjs)、[宿主结果对账](../../qa-workbench/src/main/plugin-host/result-accounting.test.ts)、[自动发现](../../qa-workbench/src/main/plugin-host/automatic-accounting.test.ts) 和 [Creator 判据](../../plugins/creator-build/tests/artifact-verification.test.cjs)。

### 不展开平台的单项观察

显式声明 `supportsItemVerification` 的用例链路使用 `preview.itemVerification: true`，零次原生提交。集合不分组，每个实例在 `items` 和 `expectedItems` 各对应一项，执行项 ID 与实例 ID 一致。后者的 `verification.checks` 冻结独立预期。通过和失败均需逐项提供同一编号、预期和可直接比较的实测值，受阻或中断的未测项明确标为跳过或未知。每项提供本轮相对证据路径和唯一匹配的 `artifacts` 文件及其 SHA-256。JSON 证据内的 `taskId`、`status`、`checks` 须与本轮执行项相符。归档按原计划回看，证据变化不改写历史。此能力与平台展开、原生构建验证和目标队列互斥。见[选区样例](../../plugins/pink-editor/README.md)。
