# qa-automation

供 QA 和研发共同使用的自动化测试工具。仓库包含 QA Workbench 桌面工作台、Creator 构建、PinK 编辑器和构建执行器，以及公共契约。开发和交付统一以 [main](https://github.com/sekiroxxxx/qa-automation/tree/main) 为主线。

工作台默认进入 Creator 构建测试。QA 可以按版本配置工程、获取平台用例、保存稳定修订、确认计划、查看结果并复验。已有 Creator 试用包沿用包内说明。

PinK 集成候选仅供内部验收。请同时取得 ZIP 旁的同版 `*-materials/` 目录，按[解压根目录的 `使用说明.md`](qa-workbench/scripts/RUNTIME.md)操作。源码用户可用桌面开发版或命令行，按同一集合单跑编辑器检查、Web 构建或依次执行并回看整轮。

## 选择入口

| 我想做什么 | 从这里开始 |
| --- | --- |
| 第一次运行 Creator，或查找上次构建 | [配套包使用说明](qa-workbench/TRIAL-BUNDLED.md) · [独立工作台](qa-workbench/TRIAL.md) |
| 用 PinK 单跑、组合运行或复验一步 | [从准备环境到验收](docs/pink-suite-acceptance.md) · [可移植集合和命令行](qa-workbench/examples/README.md) |
| 排查测试结果、提交问题、复验修复 | [QA 复验与交接](docs/qa-handoff.md) |
| 构建、调试、验证工作台或组包 | [工作台开发说明](qa-workbench/README.md) |
| 扩展平台参数、增加产物判据、使用 CLI | [Creator 执行器](plugins/creator-build/README.md) · [接入器](plugins/creator-build/connectors/launcher/README.md) |
| 维护预览、发现清单、任务或历史报告 | [自动化契约](contracts/automation/README.md) |
| 维护 Mac / Windows 跨平台底座契约与红线 | [跨平台底座契约](docs/cross-platform-foundation.md) |
| 新增 PinK 构建用例 | [源码准备与调试](plugins/pink-build/README.md#准备与运行) · [独立包使用与示例改写](plugins/pink-build/USAGE.md) · [换人复验](docs/qa-handoff.md#pink-构建复验) |
| 开发 PinK 自动化 | [连接与实例交接](plugins/pink-build/connectors/README.md) · [扩展字段和检查](plugins/pink-build/README.md#扩展字段和检查) |
| 新增 PinK 编辑器用例 | [从干净检出到登记和换人复验](plugins/pink-editor/README.md) · [同名节点切换的工程材料与正反例](plugins/pink-editor/cases/duplicate-name-selection/README.md) |
| 学习接入与选区观察 | [首次接入与离线验证](docs/pink-editor-onboarding.md) · [资源树示例](examples/pink-editor/README.md) · [主相机与灯光参考步骤](docs/pink-editor-exercise.md) |

## 工作台如何完成一次测试

1. 工作台维护草稿和用例修订。查看版本不会改变勾选。执行器读取平台实际可用的字段和候选，按版本返回定义。
2. 预览确认版本、工程、组合、参数、必要检查及未覆盖范围。若有局部故障，QA 可缩小范围并重新预览。已经确认的任务独立于后续编辑。
3. 宿主保存启动意图，执行器核对现场和执行许可。提交前写意图，提交后按原生任务回执跟踪。失联时按原请求核对，未决不重发。
4. 执行器用独立预期判断原生结果及产物。宿主核对结果完整性和归档来源。回看依据当轮记录，历史引用不能取得窗口控制权。
5. 任务完成后结算使用关系。连接器再次核验实例身份及安全条件，按使用意图保留、断开、交接或关闭。

## 维护边界

- [跨业务复验](docs/qa-handoff.md#架构复验)覆盖管理和对账。PinK 的桌面与实机验收分开记录。旧面板和人工入口保持关闭。
- 公共工作台负责数据、导航、任务观察和恢复。各业务组织自己的配置页面。PinK 测试集合只保存业务步骤和修订，本机环境单独绑定。旧个人集合保留原数据。
- 执行器解释业务约束、操作、判据和证据。产品连接器验证安装、进程、工程和窗口。PinK 与 Creator 各自维护接入逻辑。
- 公共契约只传递能力、计划和结果。新增平台的产物格式由执行器解释。涉及契约变更时，先更新契约和样例，再构建消费方，验证旧记录仍可读。
- 用隔离的测试工程、输出和个人数据目录进行开发验证。不要提交实际工程、账号、签名材料、个人设置和运行结果。
