> 历史记录。文中的入口、命令和验收结论仅适用于当时版本。当前操作请从[项目首页](../../README.md)进入。

# PinK 回归自动化测试项目

当前架构重构入口见 [工作台实施记录](qa-workbench-architecture-upgrade.md)、[工作台说明](../../qa-workbench/README.md)和 [PinK 独立后端](../../plugins/pink-build/README.md)。保留两个 QA 入口；工作台与执行器独立构建。下方既有轮次记录为历史证据，不代表本次实机验收。

面向测试组，围绕双方确认的 PinK 稳定功能回归链路，准备测试工程、业务用例及必要的自动化执行工具。目标是让版本更新后可以重复检查已有功能，及时发现退化。

## 仓库结构

本仓库同时维护执行链路与 QA 工作台，两者保留独立 `package.json` 和构建方式：

- `qa-workbench/`：React/Electron QA 工作台，负责用例编辑、测试准备、执行入口、进度与结果展示。
- `tools/build-ui/`：PinK 构建 UI 执行链路，负责计划核验、真实 UI 操作、任务观察、恢复和 JSON/HTML 报告。
- `tools/case-catalog/`：公共用例目录及只读展示生成材料。

`node_modules`、`dist`、`dist-electron`、`release`、`work`、运行结果、本机材料和凭据保存在本地。拉取后分别安装执行器与工作台的依赖。macOS 已实机验证 PinK 打包版接入、工作台配置检查和代表构建。Windows 同版实机复验待完成。

2026-10-17 的[自动化测试需求基线](../pink-automation-requirements-baseline.md)冻结了可扩展公共框架、链路独立运行及首批“基本用例＋构建链路”的目标与边界。技术选型和具体实施批次另行确认，不据此扩大已有开发授权。

已确认采用独立 PinK-Test 的方向，不把 PinK 内部自动化基座设为强制依赖。[第一版框架方案](../pink-automation-framework-design.md)以既有构建工具和 E01 编辑链路为样本，说明分层、复用、新增和扩展方式；目前为设计草案，未实现公共框架或 E01 自动化。

构建用例以[四组构建用例与平台配置设计](../pink-build-combination-design.md)及公共 JSON 为依据。四组目录已接入 v2 有序操作执行器。启动方式见[QA 工作台说明](../../qa-workbench/README.md)和[构建工具说明](../../plugins/pink-build/README.md)。所选用例、材料、计划和结果需对应同一轮。各平台与专项的覆盖范围见[迁移对照](../pink-build-steps-migration.md)。

## 当前基线

- 构建用例展示：[本地只读HTML](../pink-build-cases.html) / [Markdown索引](../pink-build-cases.md)，按平台进入用例，展开查看操作步骤和预期。公共UI与历史UI归入代表平台；开发状态和历史证据仍在原设计文档维护。页面不连接PinK、不执行测试。
- 用户确认的测试组使用基线：目前只有 CLI 构建自动化在使用，其他回归自动化尚未接入测试组流程。
- PinK 源码另有 UI 冒烟、API 测试及 CI 接线，属于可核对的复用候选；不能据此推定测试组已采用或发布包已验证。
- Creator 历史项目和线上测试平台的运行记录是参考证据，不代表 PinK 已经继承相应能力。
- 已确认首轮 38 条及条件补测 24 条。macOS首轮报告22通过/6失败/10阻塞；不同环境定向复核4通过/2失败/10仍阻塞或部分未验证，两轮分别保留，不能合并为同版26通过。2026-10-16修订用例及材料说明，本次不重测。公共框架的需求目标与边界已冻结，技术选型和具体实施批次尚未冻结；下条Windows构建工具及其他业务边界保持不变。
- 构建可从 QA 工作台或 v2 CLI 启动。Windows 也可使用 `run-build-ui.ps1 -CatalogFile`、`-StepsFile` 或 `-RunConfig`。这些入口共用配置、任务关联、最多两项调度、恢复和报告。旧独立 Plan、Profile 和 Suite 已退役，各轮结果可查[构建设计](../pink-build-ui-automation-design.md)。
- 后续本项目的文档和开发文件统一放在本目录。原始 Creator 材料保持不变。
- 2026-10-16 已按授权准备四组缺失材料（场景往返、L10N对照、构建故障/恢复、无效JSON/修复），共用一份最小游戏工程副本，故障输入放在工程外。状态为文件已准备、实机未验证；没有重测或新增自动化，原两轮结果保持不变。

## 已确认的设计方向

先确定值得保护的用户链路，再明确检查点及测试材料需求，最后选择执行方式和技术。Creator 用例是业务参考库，不要求逐行迁移或全量覆盖。

链路测试保护用户任务和模块衔接，模块行为视角用于查漏。经过模块不等于验证模块；重要缺口可用必要的短用例补足，或明确保留人工检查。

职责先分清；当前已确定使用本仓库统一维护测试项目、用例、执行链路与 QA 工作台：

| 职责           | 负责内容                                                         |
| -------------- | ---------------------------------------------------------------- |
| 测试项目和材料 | 场景、资源、业务脚本、配置及明确的初始状态                       |
| 业务用例       | 操作步骤、关键检查点、预期结果，以及链路和模块行为的关联         |
| 自动化工具     | 环境准备、产品启动、操作执行、等待、结果比较、证据收集和环境释放 |

旧 L10N 安装依赖不作为新工程的默认前提。涉及 L10N 的已选用例使用对应 PinK 随包插件；相关接入是否正确仍需验证。

## 文档入口

- [QA 工作台与执行器需求及整体架构基线](qa-workbench-executor-baseline.md)：2026-11-24 冻结需求，2026-11-26 确认全面重构的目标架构和代码布局，包含工作台前端、独立执行器后端、两套产品连接器及兼容验收条件。
- [自动化测试需求基线](../pink-automation-requirements-baseline.md)：公共框架、独立链路、首批交付、构建覆盖目标、结果可信性及待确认事项；整体需求的冻结位置。
- [独立自动化框架第一版方案](../pink-automation-framework-design.md)：既有构建工具适配、E01 编辑样本、公共执行与结果约定、复用及新增边界；先设计，不启动实现。
- [首轮回归用例与 macOS 验证](../pink-regression-cases.md)：38条首轮、24条条件补测，两轮结果、分支检查点及不立即重测的macOS交接提示词；用例唯一维护位置。
- [测试项目与材料设计草案](../pink-test-project-design.md)：38 条材料与初态映射、24 条额外材料需求、历史复用清点和独立恢复策略；仅四组缺失材料已获授权制作，其余保留设计状态。
- [四组缺失材料与 macOS 交接](../../materials/initial-gaps-2026-10-16/README.md)：实际工程/输入文件、初态、修复路径、来源及接收提示词；不代表用例已通过。
- [macOS 十条待补验执行文档](../pink-regression-macos-supplement-execution-2026-10-17.md)：十条操作/预期、材料定位、人工接管及验证启动提示词，附两轮原结果；仅交付文档，尚未补验，不扩大范围或新增自动化。
- [构建工具使用说明](../../plugins/pink-build/README.md)：独立依赖准备、一条命令运行、结果位置及当前支持边界。
- [构建 UI 自动化设计](../pink-build-ui-automation-design.md)：单平台探测、独立命令实机结果、稳定 UI 入口、Webview 适配及全平台组合流程。当前构建验证做到本次任务的真实终态。
- [四组用例、18 平台专属配置与材料](../pink-build-combination-design.md)：确认稿列出普通测试输入、全部平台搭配及第四组条件场景，文件/账号/服务前提单列；旧批次与结果折叠保留，未修改执行工具。
- [Builder 测试仓库参考](../builder-ui-test-reference.md)：真实材料、配置与任务比较、产物核验和结果展示的可借鉴设计，以及 Creator 专属依赖和不宜照搬的边界。
- [TesterArmy e2e 设计参考](../tester-army-e2e-reference.md)：固定脚本与 AI 回放、真实进度和结构化结果的参考价值，以及浏览器和 PinK 桌面接入边界；不确定统一技术选型。
- [Creator 历史自动化业务事实](../creator-automation-history.md)：旧实现的业务前提、测试材料、检查方式和执行证据，及其适用边界。
- [Creator QA 流程历史参考](../creator-qa-process-reference.md)：3d-tasks 中测试流程、材料条件和结果判定的可借鉴思路；标明 2020–2025 年来源及适用边界，不扩展现有测试范围。
- [PinK 当前业务与自动化基础](../pink-current-business-context.md)：用户手册与本地源码的业务对应关系、既有测试入口和覆盖边界。

## 当前工作边界

当前交付范围是本机的构建测试链路、用例和 QA 工作台。用例负责描述操作和预期。执行器负责配置写入、回读、提交、任务终态采集和按用例声明恢复。工程与用例所需材料由测试方准备，构建过程与实际结果由 PinK 处理。产物断言和目标环境运行验收列入后续维护。

新增设计应能对应已确认的链路或实际使用障碍。记录历史时区分需求记载、代码实现和实际执行；记录 PinK 能力时以用户确认和对应版本的接入证据为准。

平台入口、配置控件和候选在实际运行时核对。条件专项通过用例声明适用范围与所需输入。macOS 平台代表构建、OpenPaaS 入口和 Windows 专项的验证边界见[迁移对照](../pink-build-steps-migration.md)。

## 运行当前最小构建链路

首次在 `tools/build-ui` 执行 `npm ci`、`npm run build`，需要 Node.js 24+。macOS 可在 QA 工作台选择 PinK `.app` 和测试工程，从自动化入口预览。下面是 Windows PowerShell 示例。

```powershell
$build = @{ CatalogFile = '.\tools\case-catalog\public-combinations.json'; Cases = 'review.debug.web-desktop'; Pink = '<PinK.exe 路径>'; Project = '<测试工程路径>' }
.\run-build-ui.ps1 @build -Preview -PreviewFile '.\results\web-desktop-plan.json'
.\run-build-ui.ps1 @build -ExpectedPlan '.\results\web-desktop-plan.json'
```

工具启动PinK时传入指定工程路径；已在 9222 端口运行的匹配实例可直接连接。普通启动实例不会被强制关闭，需先保存并正常退出。`-Project`指定并核对目标工程；连接已有实例时要求该工程已打开，不主动切换其工程。结果保存在 `results/<本轮时间>/result.json`，结束后保留 PinK、任务及输出。

用 `-Cases` 选择目录中的用例 ID，也可用 `-Groups` 按组选择。切换工程、用例或材料后重新预览。已有 v2 步骤可通过 `-StepsFile` 启动，启动 JSON 可通过 `-RunConfig` 读取。完整参数见[工具使用说明](../../plugins/pink-build/README.md)。

## 待办

- [x] 构建用例只读展示：本地HTML和MD，平台→用例→操作步骤与预期，不显示开发跟踪信息；设计与结果不在页面编辑。页面未做浏览器实测，格式/语法检查不等于交互验收。
- [x] 桌面工作台支持配置检查和真实构建，展示运行进度、任务和报告，并可从测试记录回看。
