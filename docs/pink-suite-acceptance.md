# PinK 单跑、组合与复验

用同一份集合在桌面开发版和命令行核对计划。第一次使用可只做预览。下表是验收标准，桌面、CLI、macOS、Windows 的实测结果分别记录。旧 Creator 试用包和独立构建包都不含本次完整工作区。

## 准备开发版

两位 QA 先核对同一份源码版本。以下命令都从**仓库根目录**执行。已准备好相同版本的开发环境可跳过安装。需要 Node.js 24.2+、npm、锁定依赖和对应平台的 Electron。PowerShell 若阻止 npm 脚本，使用 `npm.cmd`。

```sh
node --version
npm --prefix contracts/automation ci
npm --prefix contracts/automation run build
npm --prefix plugins/creator-build ci
npm --prefix plugins/pink-build ci
npm --prefix plugins/pink-build run build
npm --prefix qa-workbench ci
npm --prefix qa-workbench run build
```

在同一终端为本次验收建目录并记下路径。首次启动可能需要下载 Electron。重开回看时复用原 `QA_DATA_DIR`，跳过创建新目录的步骤。目录含本机数据，勿把它作为集合发给别人。

**macOS · zsh**

```sh
mkdir -p qa-workbench/work
qa=$(mktemp -d "$PWD/qa-workbench/work/pink-qa.XXXXXXXX")
export QA_DATA_DIR="$qa/desktop" QA_PLUGINS_DIR="$PWD/plugins"
export QA_AUTOMATION_NODE="$(node -p 'process.execPath')"
mkdir "$QA_DATA_DIR" && echo "$qa"
```

**Windows · PowerShell**

```powershell
$qa = Join-Path $PWD ('qa-workbench\work\pink-qa-' + [guid]::NewGuid())
$env:QA_DATA_DIR = Join-Path $qa 'desktop'
$env:QA_PLUGINS_DIR = (Resolve-Path 'plugins').Path
$env:QA_AUTOMATION_NODE = (Get-Command node.exe).Source
New-Item -ItemType Directory -Path $env:QA_DATA_DIR -Force -ErrorAction Stop
Write-Output $qa
```

装载异常时先查工作台设置中的实际目录和 Node 路径。已保存的设置优先。执行器父目录应为本次源码的 `plugins/`，包含 `creator-build/plugin/index.mjs`、`pink-editor/index.mjs`、`pink-build/dist/plugin/index.js`。编辑器还依赖同版 `pink-build/dist/connectors/` 和仓库根目录下的 `examples/pink-editor/scene-*.mjs`，不能只复制编辑器目录。连接器或读取器更新后重启并重新预览。

## 准备同一份输入

1. 用[首次接入指南](pink-editor-onboarding.md)第 3 节复制工程，保留终端变量 `pink`、`project`、`port`。本例用正式 PinK 0.0.2.4 和匹配引擎，确保 Web Desktop 可用。工程清单版本、磁盘安装版本和实际进程身份分别记录。
2. 为区分 Y 和 Z，首次打开前只改**副本**中 `assets/selfcheck.scene` 的 Main Camera 节点，将 `_lpos.z` 从 10 改为 23.5，保留 Y 为 10。核对场景根 ID 与同名 `.meta` 的 UUID 一致，从文件另记灯光、相机的节点 ID、名称和本地坐标。预览使用这些文件与安装清单，无需连接产品。
3. 正例用[原集合](../qa-workbench/examples/pink-suite.json)。反例只在测试目录生成副本。以下命令两端相同，只覆盖副本内第二步的 Y 预期，已有文件会拒绝写入。

```sh
node -e "const fs=require('node:fs'), s=require('./qa-workbench/examples/pink-suite.json'); s.steps[0].collection.cases[0].parameters={middleExpectedY:999}; fs.writeFileSync(process.argv[1],JSON.stringify(s,null,2),{flag:'wx'})" "$qa/negative.json"
```

4. **准备真实执行时**，按首次接入指南第 4–5 节核对进程和端口，仅在空闲时启动专用窗口。确认工程可信、导入或升级完成，再按第 3 节重取场景和元数据摘要。打开 `selfcheck.scene`，展开层级，单选 Main Camera，显示检查器，核对 Y=10、Z=23.5。保持场景为活动编辑组，退出预览，确认无弹窗、未保存内容、其他操作人或未决任务。每轮开始前复核，记录 Web 调试和 MD5 初态。

## 预览与执行

在上述终端运行 `npm --prefix qa-workbench start`。从默认的「Creator 构建」切到 PinK，在「本机环境」选择程序（Mac 用 PinK.app 或包内主程序，Windows 用 PinK.exe）、工程副本、端口和预期版本。两字段示例无需另填构建材料。核实预览里的主程序和真实工程路径。

| 希望验证 | 工作区配置或「测试集合 → 导入集合」 | 应见结果 |
| --- | --- | --- |
| 编辑器单跑 | 「PinK 编辑器」选层级选区与属性同步，或导入 [pink-editor-only.json](../qa-workbench/examples/pink-editor-only.json) | 仅接已有实例。灯光 → 相机 → 灯光，每步检查名称和本地 Y，再检查恢复原选区、文件不变、释放，共九项。零构建 |
| Web 单跑 | 「PinK 构建」选 Web Desktop、真实构建，调试关和 MD5 缓存开在同一组，或导入 [pink-web-only.json](../qa-workbench/examples/pink-web-only.json) | 独立构建允许启动产品。两个字段共一次提交，正常完成保留末组设置 |
| 顺序合跑 | 依次从两个工作区点「加入测试集合」，从空集合开始，或导入 [pink-suite.json](../qa-workbench/examples/pink-suite.json) | 先九项，再沿用同一程序、工程、端口、PID、进程启动时间和窗口，Web 一次 |
| 预期失败 | 临时导入 `$qa/negative.json`，不覆盖正例 | 预览仅第二步 Y 改为 999。实测应为 10，第三步和收尾仍有记录。现场可靠时 Web 一次，整轮仍失败 |

两步合跑时，在 Web 步骤勾选「续接上一步实例」（`followStepId` 指向紧邻的编辑器步骤）。「须先通过」保持空选，添加 `requires` 会改变反例结果。点「预览整轮」，核对编辑器修订 `1`、Web 修订 `field-cases-2026-11-26-v1`、材料、预期、分组和提交次数。临时运行无需保存。修订不符先核对差异，显式更新副本再预览。

仅在获准实机后点「确认并执行」。切页后从「PinK 运行记录」按原运行号跟踪。四轮各确认一次，按每轮不同的原生任务号计数，依次应为 0、1、1、1。每轮确认收尾后再进行下一轮。遇到停止、身份不符、受理不明或收尾未确认，暂停后续操作，按原请求查回执，不重新发起或换窗口续接。

要验证两个字段都发生变化且留值，执行前在测试副本中准备调试开、MD5 关，重开面板确认初态。后续沿用上一轮留值时，已符合目标的字段只能证明回读、提交和终态，不能证明本轮改写过它。

## 换人回看与复验

- **核对原件**　在同一数据目录重开工作台。按运行号核对每步的任务号、来源、实际身份和恢复、释放结果。默认原件在 `desktop/automation/<插件 ID>/<任务号>/`，从 `record.json` 的 `artifacts` 找原件。编辑器查看 `selection/result.json` 的 `step-2.position-y`。Web 按同一原生任务号核对配置回读、入队、终态和成功卡片，重开面板检查末组留值。输出名可自动递增。缺证、未执行、未决与原始断言失败分开记录，产物内容不在此例范围。
- **只复验一步**　原轮已终结且收尾可信时，从反例报告「创建复验」，仅选编辑器。复核仍保留 999 和来源关联，计划零构建，再决定是否确认。验证正常预期时用未改的编辑器单跑样本另起对照。仅选 Web 会失去原续接来源，须另行确认独立启动及提交权限。原记录不变。
- **复用导出文件**　点「导出集合」，检查无本机路径。正反例的集合编号与修订相同，请分别命名并核对预期。用下方命令对照桌面预览，将 `$qa/export.json` 换成实际文件路径。也可直接用表中三个 `qa-workbench/examples/` 下的 JSON 或 `$qa/negative.json`。命令默认只预览，另行获准执行才加 `--run` 并在新计划下输入 `RUN`。两种入口各记运行号和回执。

```sh
node qa-workbench/scripts/suite.mjs --data "$qa/cli" --suite "$qa/export.json" --executable "$pink" --project "$project" --port "$port" --version 0.0.2.4
```

关联复验需要原数据目录中的运行记录，见[命令行说明](../qa-workbench/examples/README.md)。换机器只收到集合和脱敏记录时，重新绑定本机环境并发起新对照，人工记录新旧运行号。

最后回到「Creator 构建」。若有原测试数据，核对查看版本不改变勾选或稳定修订，原配置与历史记录可读，缺证结论没有被改写。空目录只记录入口可达，旧数据和 Creator 产品行为另列未验。确认无未决与待保存内容后，正常退出自建测试窗口。
