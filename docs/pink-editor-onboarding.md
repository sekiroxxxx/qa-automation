# 第一次接入 PinK 编辑器

新增可供工作台选择的用例，请走[编辑器插件开发路径](../plugins/pink-editor/README.md)。本页演示独立的资源树操作，单独运行示例不会将它登记到工作台。

从[仓库首页](../README.md)进入[QA 复验与交接](qa-handoff.md)。先跑通已有的[资源树示例](../examples/pink-editor/README.md)，验证你能独立准备环境、接入指定窗口、识别一次预期失败并恢复现场。使用源码和独立入口，无需启动 QA Workbench、打包插件或提交构建。

**只做离线自检时，完成第 1–3 节就停。** 第 4 节开始需要获准使用的真实 PinK 和测试环境。建议在独立测试账户中操作，保留日常窗口和个人设置。

## 1. 确认代码与工具

使用包含本指南的 `main`，两位接手者应记录并核对相同的 Git 提交号。复验指定版本时，请以交接方给出的完整提交号为准，避免后续更新改变结果。

已有干净副本可直接进入根目录。首次获取时在**没有 `qa-pink-first` 子目录的父目录**执行以下命令。如需离线操作，请先取得相同版本的源码快照和缓存。

```sh
git clone --branch main https://github.com/sekiroxxxx/qa-automation.git qa-pink-first
cd qa-pink-first
```

以下均从**仓库根目录**执行，使用同一终端。macOS 用 zsh，Windows 用 PowerShell。每步成功后再继续，预期失败和无匹配的查询另有说明。其他错误请先记录命令及首条错误。若只有源码快照，用随附的提交号和文件清单替代 Git 查询。

```sh
git rev-parse HEAD
git status --short
node --version
npm --version
```

核对提交号，干净检出的状态应为空。PinK 开发需要 Node.js 24.2.0 或更高版本，低于此版本请先升级，再安装依赖。可用 24.15.0 复验。PowerShell 若阻止 `npm.ps1`，将命令中的 `npm` 换成 `npm.cmd`。

## 2. 编译和离线自检

先准备公共契约，再编译插件。以下安装命令仅使用本机 npm 缓存。若出现 `ENOTCACHED`，在允许联网的开发环境中去掉两条 `ci` 命令的 `--offline`，或向环境负责人获取与锁文件匹配的缓存。不要复用他人编译好的 `dist`。

```sh
npm --prefix contracts/automation ci --offline --no-audit --no-fund
npm --prefix contracts/automation run build
npm --prefix plugins/pink-build ci --offline --no-audit --no-fund
npm --prefix plugins/pink-build run build
node -p "require('node:fs').existsSync('plugins/pink-build/dist/connectors/index.js')"
```

最后一行应输出 `true`。缺失时先核对当前目录及前面的编译错误。

```sh
node --test plugins/pink-build/dist/connectors/index.test.js
node --test plugins/pink-build/dist/connectors/session.test.js
node --test examples/pink-editor/run.test.mjs
```

三次均应退出 0，失败数为 0。此版本的编辑器示例有 7 项测试，包含错误 UUID 和恢复失败。这里使用模拟连接与界面，未验证真实产品。

## 3. 自备可丢弃的工程

将[示例工程](../plugins/pink-build/fixtures/failure-continuation/project)复制到仓库外。每位接手者都从原件新建一份。只复制工程，不运行历史自检脚本。安装路径和端口按实情修改，路径必须为绝对路径。

**macOS**

```sh
pink="/Applications/PinK.app"
port=9222
project="$(mktemp -d "${TMPDIR:-/tmp}/pink-qa.XXXXXXXX")" && cp -R plugins/pink-build/fixtures/failure-continuation/project/. "$project/"
printf '%s\n' "$project"
```

**Windows PowerShell**

```powershell
$pink = 'D:\Apps\PinK\PinK.exe'
$port = 9222
$project = Join-Path ([IO.Path]::GetTempPath()) ('pink-qa-' + [guid]::NewGuid())
Copy-Item -LiteralPath 'plugins/pink-build/fixtures/failure-continuation/project' -Destination $project -Recurse -ErrorAction Stop
Write-Output $project
```

**两端共用**。记录副本路径、工程版本、场景 UUID 和两份文件摘要。首开导入后与用例结束后各执行一次同一命令，便于区分导入和测试造成的变化。

```sh
node -e "
const fs = require('node:fs')
const dir = process.argv[1]
const read = name => fs.readFileSync(dir + '/' + name)
const scene = 'assets/selfcheck.scene'
console.log('project', dir, JSON.parse(read('package.json').toString().replace(/^\uFEFF/, '')).pink)
console.log('scene UUID', JSON.parse(read(scene + '.meta').toString()).uuid)
for (const name of [scene, scene + '.meta'])
  console.log(name, require('node:crypto').createHash('sha256').update(read(name)).digest('hex'))
" "$project"
```

原始工程声明的 PinK 版本为 `1.127.0`，场景 UUID 为 `67342b60-b0c8-43b6-a1d1-0a801a972819`。版本指工程清单中的值，实际应用版本另记。文件缺失或身份不同先核对副本。到此可以交回离线记录。

## 4. 实机前核对

先取得测试许可，准备匹配的引擎和打包版 PinK。核对应用版本、实际加载的引擎和工程。不要把工程声明或本机引擎配置当作运行时版本。准备一个本机空闲调试端口（1024–65535），本文用 9222。

**macOS** 使用 `.app` 包，主程序应为 `PinK`。

```sh
ps -axo pid=,comm= | grep '/Contents/MacOS/PinK$'
/usr/sbin/lsof -nP -iTCP:"$port" -sTCP:LISTEN
```

**Windows PowerShell** 使用 `PinK.exe`。接入器会调用 `powershell.exe`，本练习无需 PowerShell 7。

```powershell
Get-CimInstance Win32_Process -Filter "Name = 'PinK.exe'" -ErrorAction Stop |
    Select-Object ProcessId, ExecutablePath
Get-NetTCPConnection -ErrorAction Stop |
    Where-Object { $_.LocalPort -eq $port -and $_.State -eq 'Listen' } |
    Select-Object LocalAddress, LocalPort, OwningProcess
```

| 查询结果 | 下一步 |
| --- | --- |
| 无运行中的 PinK 且端口无监听 | 执行第 5 节。macOS 上两条查询无匹配时可返回 1，需确认没有查询错误。 |
| 已有专用测试窗口，安装、工程副本和端口归属均正确 | 无未保存内容、无未决任务且无人操作后，跳到第 6 节。 |
| 端口由其他程序占用 | 尚未启动时可换空闲端口。已有窗口不能靠更换变量给它开启调试。 |
| 日常窗口仍在、进程路径不可读、监听归属不明或查询失败 | 先停。请操作人确认已有工作已保存并协调环境，不能强关、抢占或把查询错误当作空闲。 |

## 5. 仅在空闲时启动

下段调用[公开接入器](../plugins/pink-build/connectors/README.md#在自己的执行器中使用)。`attachOnly: false` 允许启动，也可能接入符合条件的现有实例。它会打开工程，可能产生导入缓存或工程升级。命令只读取窗口身份，结束时释放本轮连接，保留窗口。

```sh
node --input-type=module -e "
import { openPink } from './plugins/pink-build/dist/connectors/index.js'
const [pink, project, port] = process.argv.slice(1)
const session = await openPink({
  pink, project, port: Number(port), attachOnly: false,
  taskId: crypto.randomUUID(), signal: AbortSignal.timeout(120000)
})
try {
  console.log(session.mode, session.pid, session.startedAt, await session.verify(true))
} finally {
  await session.finish(true)
}
" -- "$pink" "$project" "$port"
```

记录输出和退出码。空闲启动应为 `started`，`attached` 表示接入了已有实例。只记录已经核对的模式。对照实际安装、PID、进程启动时间、窗口号和副本路径。若出现意外窗口，停止操作。

遇到 `workspace-trust` 或 `workbench-dialog`，先等命令结束。由操作人核实副本来源和弹窗内容，自行决定是否继续。接入失败后产品可能仍在运行，先复查第 4 节，不要重复启动。

## 6. 核对已有实例

等首次导入结束，确认资源可见、无待保存内容和遮挡。重新执行第 3 节的摘要命令。若首开升级了 `package.json`，记录升级前后值，重新核对工程及材料。若场景或元数据意外改变，先查明原因再确定测试初态。

```sh
node plugins/pink-build/connectors/scenarios/usage.mjs "$pink" "$project" "$port"
```

此命令和下面的编辑器示例均用 `attachOnly: true`，不会启动应用。成功时两个调用方已各自连接并释放。对照 `instance` 中的安装、工程、窗口号、PID 和启动时间，`workbench.mode` 应为 `attached`。`readyState` 只能说明工作台网页的加载状态。进程重启后须按新任务重新核验，不能作为原实例续接。

## 7. 验证一次成功和一次预期失败

在资源树清空搜索、展开 `assets`，使根行和场景行同时可见。**单击一次** `selfcheck.scene` 的名称并等界面稳定，不要双击打开。运行期间停止手动操作。

```sh
node examples/pink-editor/run.mjs "$pink" "$project" --port "$port"
```

确认正例的状态、恢复和释放均符合下表，且全零 UUID 与副本的实际 UUID 不同，再运行反例。

```sh
node examples/pink-editor/run.mjs "$pink" "$project" --port "$port" --expect-uuid 00000000-0000-0000-0000-000000000000
```

每次命令结束立即用 macOS 的 `echo $?` 或 PowerShell 的 `$LASTEXITCODE` 读取退出码。按终端路径打开各自的 `results/pink-editor-<任务ID>/result.json`。

| 结果 | 应看到的事实 |
| --- | --- |
| 正例，退出 0 | `status: pass`，`checks` 的 selected、label、uuid 全为真。 |
| 反例，退出 1 | `status: fail`，只有 `checks.uuid` 为假。实际 UUID 仍等于 `expected.metaUuid`。 |
| 退出 2、无报告或其他异常 | 检查首条错误和报告的 `phase`、`error`、`restoreError`、`closeError`、`finishError`。不能计为反例成功。 |

**两轮都要检查**任务号不同、同一实例与工程、`before → root → actual → after` 的单选和焦点依次为场景、根、场景、场景，`restored: true` 且 `finish: released`。原窗口仍开着。复查第 3 节两份文件摘要与导入后的初态一致。

## 8. 退出与交接

- 现场或释放不明时停止后续操作。出现 `unresolved` 或同一安装的 `.active` 时，按[串行使用说明](../plugins/pink-build/README.md#同一安装的串行使用)核对原任务。不要凭超时或 PID 消失删除占用。正常收尾的 `.last` 可保留。
- 仅对自己启动且已确认空闲的测试实例正常退出，再用第 4 节确认该 PID 和监听已消失。借用的窗口留给原操作人。若紧接着复验[主相机与灯光](pink-editor-exercise.md)，可保留专用实例到复验结束。
- 交给下一人时写明代码提交、系统、Node、PinK、引擎、材料版本及变化，附实际命令、退出码、两份脱敏报告、首个差异与恢复结果。离线、macOS 实机、Windows 实机分别记录，缺项标为未验。
- 下一人另取干净源码、新工程副本和新实例，自行核对元数据并复验。两人之间不要求 PID 相同。若需要原作者口头补充才能继续，请记录卡住的步骤和缺失信息。
