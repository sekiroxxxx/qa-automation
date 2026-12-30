# 同名节点切换与位置归属

`editor.duplicate-name-selection@1` 检查从一个 QA Pair 切换到另一个同名节点后，检查器是否跟随选区。它只接入已有 PinK 窗口。先预览，实际操作与构建另行确认。

## 从同一提交取材料

换机时单独提供以下两组文件和 SHA-256 清单，保留仓库相对路径。先对照交付的源码提交、文件摘要及两端各自的构建号。没有源码时，从材料根目录开始，运行程序放在另一目录。集成候选需同时包含工作台、集合 CLI 和配套插件。

- `plugins/pink-build/fixtures/failure-continuation/project/` 下的 `package.json`、`tsconfig.json`、`assets/selfcheck.scene` 及其 `.meta`。
- `plugins/pink-editor/cases/duplicate-name-selection/` 下的本说明、[场景](fixtures/duplicate-name-selection.scene)、[元数据](fixtures/duplicate-name-selection.scene.meta)和下表的三个集合。运行代码由配套插件提供。

独立预期来自新场景的两个直属子节点，核对场景根 ID 与元数据 UUID 相同，按组件、`_id` 和 `_lpos` 区分节点。

| 层级顺序 | 节点 ID | 本地 X / Y / Z |
| --- | --- | --- |
| 第一个 QA Pair（灯光） | `c0y6F5f+pAvI805TdmxIjx` | −4 / 2 / 7 |
| 第二个 QA Pair（相机） | `c9DMICJLFO5IeO07EPon7U` | 9 / 10 / 23.5 |

## 准备工程副本

源码用户先按 `qa-workbench/examples/README.md` 的第一段命令准备依赖。从仓库根目录或上述材料根目录执行，使用同一终端。安装位置和空闲端口按实情修改。只把新场景和元数据放进副本的 `assets/`，保留原场景。

**macOS · zsh**

```sh
qa=$(mktemp -d "${TMPDIR:-/tmp}/pink-pair.XXXXXXXX")
caseDir="$PWD/plugins/pink-editor/cases/duplicate-name-selection"
project="$qa/project"
cp -R plugins/pink-build/fixtures/failure-continuation/project "$project"
cp "$caseDir/fixtures/duplicate-name-selection.scene"{,.meta} "$project/assets/"
pink="/Applications/PinK.app"
port=9222
```

**Windows · PowerShell**

```powershell
$qa = Join-Path ([IO.Path]::GetTempPath()) ('pink-pair-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $qa -ErrorAction Stop | Out-Null
$caseDir = (Resolve-Path 'plugins/pink-editor/cases/duplicate-name-selection').Path
$project = Join-Path $qa 'project'
Copy-Item -LiteralPath 'plugins/pink-build/fixtures/failure-continuation/project' -Destination $project -Recurse -ErrorAction Stop
Copy-Item -LiteralPath "$caseDir/fixtures/duplicate-name-selection.scene","$caseDir/fixtures/duplicate-name-selection.scene.meta" -Destination "$project/assets/" -ErrorAction Stop
$pink = 'D:\Apps\PinK\PinK.exe'
$port = 9222
```

记下 `$qa` 路径。另存要长期保留的工程副本及完整测试记录，避免临时目录清理后丢失。

## 核对三份计划

下表各预览一次。集合只含业务输入，预览另绑定程序、工程和端口。

| 集合 | 预览预期 | 真实执行时另核对 |
| --- | --- | --- |
| [editor.json](fixtures/editor.json) | 编辑器 9 项必检，零构建 | 层级与检查器均指向相机，名称 QA Pair、XYZ 与文件一致。恢复灯光、文件不变、释放使用权 |
| [editor-stale-y.json](fixtures/editor-stale-y.json) | 相同材料和目标，只有 `switch.position-y` 的预期从 10 改为 2 | 健康现场实际 Y=10，仅此项失败，仍恢复和释放。故意错预期无法证明真实面板曾滞后 |
| [web.json](fixtures/web.json) | 先正例，再续接同一进程、窗口和工程，Web Desktop 调试关、MD5 开同组一次 | 仅在可交接时操作。即使普通断言失败，收尾可靠仍可能构建。核对同一原生任务的回读、入队、终态、成功卡及重开留值 |

将下例中的 `editor.json` 分别换为另两份文件。默认只预览，核对计划中的目标、用例修订、材料摘要和各项预期。

- 源码根目录使用 `node qa-workbench/scripts/suite.mjs`。
- 已带集合命令的运行目录从含 `app`、`plugins`、`runtime` 的目录执行，先用配套 Node 运行 `app/scripts/verify-runtime.mjs`。下面用 `./runtime/node app/scripts/suite.mjs` 替换源码命令前缀，Windows 用 `.\runtime\node.exe app/scripts/suite.mjs`。核对标准错误中的实际目录、构建号与插件来源。缺件时取回匹配程序，勿从开发目录补脚本。

```sh
node qa-workbench/scripts/suite.mjs --data "$qa/cli" --suite "$caseDir/fixtures/editor.json" --executable "$pink" --project "$project" --port "$port"
```

**拒绝错误修订**　另存一份 `editor.json` 到测试目录，仅将 `steps[0].collection.cases[0].caseRevision` 改成字符串 `"999"`。用新文件路径预览，当前目录应提示修订不对应，不能确认。不要改原集合或用自动更新绕过差异。

## 实机与换人复验

确认安装版本、引擎和工程相符。已有归属明确的专用测试窗口时，核对实际工程与端口，跳过启动。若有其他 PinK 窗口、端口占用或归属不明，先停，不能靠改端口接管。源码用户可对照 `docs/pink-editor-onboarding.md` 第 4、5 节。

**仅在获准实机且已确认空闲时启动一次。** 在源码根目录或上述运行目录执行。使用运行目录时将首行的 `node` 换为配套 Node，保留导入路径。命令结束后保留测试窗口。核对进程、启动时间、窗口与工程；如遇信任提示或结果不明，先人工核对原实例，勿重复启动。

```sh
node --input-type=module -e "
import { openPink } from './plugins/pink-build/dist/connectors/index.js'
const [pink, project, port] = process.argv.slice(1)
const s = await openPink({ pink, project, port: Number(port), attachOnly: false,
  taskId: crypto.randomUUID(), signal: AbortSignal.timeout(120000) })
try { console.log(s.mode, s.pid, s.startedAt, await s.verify(true)) }
finally { await s.finish(true) }
" -- "$pink" "$project" "$port"
```

导入或升级结束后复核工程版本、场景和元数据摘要。打开 `duplicate-name-selection.scene`，使场景为活动编辑组，退出预览，展开层级，单选第一个 QA Pair，两个节点与检查器都应可见。无弹窗、未保存内容、其他使用者或未决操作后再重新预览。

使用集成候选时打开随附的工作台。若仅有内部 `resources` 目录，另备与 `app/build-info.json` 中 `electronVersion` 匹配的 Electron。新建独立目录 `$qa/desktop`，在当前终端将环境变量 `QA_DATA_DIR` 设为其绝对路径，再用 Electron 可执行文件打开 `resources/app` 的绝对路径。核对插件和 Node 均来自此运行目录。

- 工作台先核对实际加载的 `pink-editor` 与配套 `pink-build`。新建编辑器步骤应能看到两条用例，手选「同名节点切换与位置归属」。若沿用了旧草稿，先保留草稿。用「测试集合 → 导入集合」逐份导入，核对本机环境后预览。缺用例时先检查旧目录偏好、实际版本和修订。
- 获准后逐轮确认。命令行只对真实安装追加 `--run` 并在终端核对后输入 `RUN`。两入口分别确认，等前轮结算再开始下一轮。按运行号在「PinK 运行记录」或相同数据目录的 `--view` 查看结果。
- 按编辑器任务号定位原件。默认在数据目录的 `automation/pink-editor/<任务号>/record.json`，从 `artifacts` 打开 `duplicate-name-selection/result.json`。看 `firstDifference`、`checks` 和 `handoff`。归属正确但值仍是旧位置时，属性应失败。若层级已切换而检查器仍属于旧节点，查看 `lastOwnership`，归属未确认时保留现场，不补点或继续构建。首次点击前若 `beforeInput` 与计划摘要不符，先查材料变化，释放成功不代表本轮通过。
- 第二人换副本独立取预期，保留原轮与原集合，再做修改和对照。原轮结束且可复验时，可从原数据目录只选编辑器创建复验，核对原轮关联及零构建。仅收到集合时另开对照，不能据此控制原任务。
- 用完只正常退出自己新建、已确认无未保存内容和任务的窗口。借用的实例留给原操作人。
