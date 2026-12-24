# PinK 构建执行后端

本页供**源码开发和打包**使用。已经拿到独立包时，直接读包内 README。它来自[分发包使用指南](USAGE.md)，包含两平台命令、改写练习和换人复验步骤。工作台当前只开放 Creator，PinK 通过公开 CLI 运行。

```text
plugin/          公共接口适配、任务与归档；internal/ 为原生进程协议
cli/             与工作台使用同一插件实现的开发者入口
builtin-cases/   字段 schema、展示信息、预设集合及原有执行引擎的参考材料
executor/        字段集合编译、Builder 操作、断言、原生进程与报告
connectors/      安装解析、启动、窗口连接和工程身份核对
examples/        配置和构建的公共请求，源码测试和分发包共用
fixtures/        隔离验证夹具，不随运行包交付
scripts/         本包构建和打包
```

## 准备与运行

源码开发需要 Node.js 24+ 和 npm。先在仓库根目录用 macOS 终端或 Windows PowerShell 构建公共契约，再进入插件目录。后续命令均在 `plugins/pink-build` 中执行。

```sh
npm --prefix contracts/automation ci
npm --prefix contracts/automation run build
cd plugins/pink-build
npm ci
npm run build
node --test dist/plugin/example.test.js
node dist/cli/index.js describe
```

示例测试使用临时安装信息和工程，直接调用 CLI，无需安装 PinK。它核对配置回读与恢复的计划，并确认错误版本会被拒绝。运行 `npm test` 可检查本包全部测试。改动 TypeScript 后先重新构建，单独编辑请求 JSON 无需编译。

Windows 编译和示例预览不要求 PowerShell 7。另有两项依赖。

- 完整 `npm test` 会分别调用 `pwsh.exe`（PowerShell 7）和 `powershell.exe`（Windows PowerShell），请确保两者均在 PATH 中。
- 源码和独立包的 [Windows 接入器](connectors/host.ts) 运行实机任务时调用 `powershell.exe`，需要能用 `Get-CimInstance` 和 `Get-NetTCPConnection` 查询进程和端口。

### 用真实安装预览一条用例

先复制 [configuration.json](examples/configuration.json) 到个人临时目录，替换三个占位值。文件使用 UTF-8 编码。源码和独立包接受同一种公共请求 `TaskRequest`。

| 字段                 | 如何填写                                                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `target.executable`  | macOS 例如 `/Applications/PinK.app`，Windows 例如 `D:/Apps/PinK/PinK.exe`。Windows JSON 路径也可用双反斜杠                         |
| `target.projectPath` | 含 `package.json` 的隔离测试工程绝对路径。仅预览时可用仓库内 `plugins/pink-build/fixtures/failure-continuation/project` 的绝对路径 |
| `target.version`     | 填测试计划要求的 PinK 版本。指定后会与安装包 `product.json` 的 `pinkVersion` 对照，不符或无法确认时停止。省略此键表示不限制版本    |

在源码目录按系统选一条，替换请求副本和输出目录路径。预览只读安装和工程信息，在输出目录写计划，不连接产品。若使用独立包，改用[包内 Node 命令](USAGE.md#先预览)，无需另装 Node 或 npm。

```sh
# macOS
node dist/cli/index.js preview "/Users/qa/PinK QA/configuration.json" "/Users/qa/PinK QA/output"
```

```powershell
# Windows PowerShell
node .\dist\cli\index.js preview "D:\PinK QA\configuration.json" "D:\PinK QA\output"
```

核对 `items` 的就绪状态、`canStart`、`plannedSubmissions` 和 `expectedItems`。配置示例在 Web 桌面设置 `debug=false`，应有一项、零次构建，检查包含 `readback` 和 `restore`。

按[改写用例](USAGE.md#改写用例)增加 MD5 检查，再用 [web-desktop-build.json](examples/web-desktop-build.json) 的独立副本预览一次显式分组的构建。后者关闭调试、开启 MD5 缓存，预期一组两项、一次提交并恢复配置。可故意填错版本验证拒绝路径。签名和私有输入参见[材料说明](../../materials/build-ui/README.md)。

两份示例都不修改 `outputName`。构建时按提交快照中的输出名关联任务。PinK 为避开重名自行递增的显示值会保留，不能仅据此判定恢复失败。只有用例实际改写输出名且要求恢复时才回写原值。此类构建还会在关闭配置页后核对原保存值，详见[输出名恢复用例](executor/build-step-scheduling.test.ts)。

### 真实执行与排查

首次使用隔离工程时，先确认目标 PinK 能解析该工程所需的引擎，并能在 Builder 中看到目标平台。若出现工作区信任或其他确认对话框，停止自动化，由操作人核实工程来源并决定如何处理。自动化不会代答。遇到“平台列表尚未完整就绪”时，先检查引擎加载、待处理对话框及 Builder 实际状态，再核对本轮记录。预览成功不能证明这些条件已满足。

确认工程可丢弃、当前无人操作、已有工作已保存后，才将命令中的 `preview` 换成 `run`。CLI 会按当时文件重新预览并立即执行。`configuration` 会操作真实界面并尝试恢复。`build` 会提交真实构建。根目录的 `run-config-ui.ps1` 和 `run-build-ui.ps1` 都以请求中的模式为准，未加 `-Preview` 即执行。

使用本次 `run` 的任务编号，在输出目录的 `pink-build/<任务编号>/` 中[查看结果与换人复验](USAGE.md#查看结果与换人复验)。保留原始请求，输出的 `request.json` 还含预览和字段快照。交接验收见 [QA 复验清单](../../docs/qa-handoff.md#pink-构建复验)。

调试时用 `node --inspect-brk dist/cli/index.js preview ...` 替换上述命令的启动部分。断点先落在编译后的 CLI，预览和成员装配可对照 [plugin/index.ts](plugin/index.ts)。[plugin/executor.ts](plugin/executor.ts) 另启原生步骤进程，父进程断点不会自动跟进。先用 `cases.json` 核对生成的步骤，再按 `execution.log` 和原始结果定位。接入方式见[连接器说明](connectors/README.md)。

## 扩展字段和检查

先让 AI 根据 `describe` 核对现有字段、平台和修订。若请求已能表达目标，只改示例副本。需要新能力时，给出最小操作、预期值的独立来源、应失败的反例、证据位置和恢复条件，再按下列顺序查代码。

1. [字段能力](executor/field-capabilities.ts)决定哪些操作可用。[字段集合编译](executor/field-collection.ts)将目标值装配为步骤。仅改展示名或四组设计文件不能增加 UI 操作。
2. [构建步骤](executor/build-steps.ts)执行操作并保留证据。[分组与判定](plugin/execution-groups.ts)在预览时列出必要检查，执行后按成员和原生任务核对。预期来自请求或预先声明的规则，不能从实测值反推。
3. 参照[插件测试](plugin/index.test.ts)覆盖正常、受阻和缺证据场景。例如任务实际成功但成功卡片属于其他任务时，该字段不得通过。补齐相关测试，重建后再复验真实目标。公共合同有变动时同时核对[工作台消费方](../../docs/qa-handoff.md#架构复验)。

## 字段与一次构建

用例描述从执行器支持的字段能力及 schema 生成。每个字段是一个基础用例；发布、调试、混合是预设成员集合。QA 可选择一个或多个平台及字段成员，调整测试值。

后端将同一平台的成员编译为一条原生执行链路，操作所选字段、回读、收集必要的已有配置、提交一次构建，再核对同轮入队参数、终态参数、原生结果和成功卡片。缺少卡片证据、重复上报或卡片归属不符时，该项不能通过。选择多个平台时分别装配，同组重复设置同一字段会被拒绝。配置检查模式包含恢复且不提交构建。构建模式下显式分组要求恢复，未分组的构建可能保留本次设置。

当前描述使用执行器维护的字段能力和静态候选信息，实际可操作性仍由目标 Builder 确认；不把 schema 字段存在当成实机适用或通过。现有 PinK 引擎的构建判据继续使用，其适用范围不扩展为已验证所有产物效果。

最终公共归档由后端主动写出，不依赖工作台轮询。字段结果来自执行输出中的实际断言；缺少分项结论时保留未知，不因整体构建成功替所有字段记通过。

### 历史检查的适用范围

源码仓库的 [run-history-ui.ps1](../../run-history-ui.ps1) 是 Windows 历史界面专项。它通过 PATH 中的 `node.exe` 调用 `dist/executor/history-cli.js`。须显式提供 `-Pink`（`PinK.exe` 完整路径）、`-Project`、`-SuccessResult` 和 `-FailureResult`。后两项需要同工程、同安装版本和提交的旧版原生结果，且 `cases[].task` 中能唯一定位对应任务及输出名。公开插件的 `record.json` 和只含 `tasks[]` 的结果不能直接代入。

[历史页读取器](executor/history-page.ts) 的 `readHistory` 依赖旧版 `.pk-build-inner`、搜索框、筛选菜单及批次控件。缺少这些控件时无法复验该专项。常规构建另用 `readSuccessCard` 按任务 ID、平台和输出名核对新版成功卡片，卡片通过不代表历史搜索、筛选和折叠已兼容。

### 验证范围

构建回执已确认、但定位任务或读取成功卡片时连接中断，报告保留已收集的原生终态，停止后续派发。对已提交的任务先查原回执。按[同一安装的串行使用](#同一安装的串行使用)确认收尾后，再决定是否重新执行。

工作台与插件通过 `supportsPlatformVerification` 冻结各成员的平台归属及必要检查。两字段双平台共四项，构建模式计划提交两次，配置模式零提交。两组各含上述两字段时共八项，构建模式计划提交四次。计数以字段和平台均适用为前提。预览、原生进度与宿主归档的核对见[跨业务复验](../../docs/qa-handoff.md#架构复验)。

## 同一安装的串行使用

同一用户目录下、使用本版连接器的执行入口共用安装级使用权。即使指定不同工程或端口，同一安装也要等上一轮完成收尾。旧执行器和其他系统用户不受此约束，请勿同时操作。下一执行器可以重新连接已核验的同一产品进程，仍需核对程序、进程启动身份、工程、端口和窗口。断开控制连接并不要求退出产品。

本轮使用记录保存在用户主目录的 `.pink-build/uses/`。正常收尾将对应的 `.active` 记录转为 `.last`，供下次交接核对。遇到占用、未决提交、人工改动或异常退出时，先保护现场。

1. 按提示定位**这一安装**的记录，核对执行器进程、使用编号、任务、工程和原生任务回执。记录损坏或证据不足时请联系维护者，不要删除或重试提交。
2. 若原执行器仍在工作，等待收尾。若现场有人工修改，请先保存。核对原生队列已空闲、提交已结算且不存在未完成的写入。
3. 仅在原操作进程已经退出、原实例已安全结束、现场问题已人工处置且没有其他使用者时，由操作人将对应 `.active` 移出该目录并归档，保留 `.last` 和原任务证据，再重新预览。不能仅因等待超时、进程号消失或仍有旧文件就认定可以接管。

## 独立打包

[打包脚本](scripts/package.mjs) 需要当前 Node 随附的 `LICENSE`。用 `node -p "process.execPath"` 查看实际路径。若可执行文件位于 `bin/`，脚本从 `bin/` 的上一级目录读取许可，否则从可执行文件同目录读取（通常在 Windows 的 `node.exe` 旁）。缺失时请选择带许可文件的完整 Node 发行版。

```sh
npm run package
```

默认生成 `release/pink-build/`，目标目录必须尚不存在。保留已有包时，可在 `npm run build` 后执行 `node scripts/package.mjs /absolute/destination` 指定新目录。每个系统和架构单独打包。交付整个目录，包含插件入口、运行依赖、Node 及许可、字段定义和展示信息、两份示例及已有实例交接示例。工作台可发现插件，当前 PinK 的 QA 入口仍为 CLI。

打包自动执行[离线验包](scripts/verify-package.mjs)。它使用包内运行时读取字段并预览两个示例，核对就绪状态、检查项和提交数，不连接产品。也可用 `node scripts/verify-package.mjs /absolute/destination` 复核同版本的包。验包通过后，再由接手人从仓库外按包内 README 复验。签名材料、完整工程和运行结果不随包分发。

本机测试包括原有引擎回归、字段集合单次／多平台装配，以及无需启动产品的受阻报告运行。实际 PinK 构建、目标平台环境及 Windows 行为仍需按交付样本验收；离线测试和接口样例不能代替实机构建证据。
