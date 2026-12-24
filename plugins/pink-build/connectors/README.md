# PinK 接入与交接

在 Node.js 执行进程内通过 `dist/connectors/index.js` 使用接入器。它核对安装、进程、调试端口、工程和工作台窗口，保护同一安装的串行使用。它随 PinK 插件交付，运行时需要 Node.js 24.2.0 或更高版本，只依赖本目录和插件锁定的 `playwright-core`。调用方自行判断业务就绪、操作结果、恢复和收尾。

## 先离线复验

在源码的 `plugins/pink-build` 下按[插件说明](../README.md)准备依赖并构建，再运行以下命令。

```sh
node --test dist/connectors/index.test.js
```

这组测试模拟系统进程、调试连接和工作台，使用隔离的临时用户目录，实际执行安装解析、启动与接入决策、身份核验、串行保护和下面的交接示例。另用 `node --test dist/connectors/session.test.js` 运行与现有构建、历史消费者的联调测试。两组均不启动 PinK。

## 只接已有实例

选择可控的测试安装和单文件夹工程，确认无人操作、没有待处理的任务，且该实例已通过本机调试端口打开目标工程。以下命令在插件根目录执行，替换为实际路径和端口。

```sh
node connectors/scenarios/usage.mjs "/Applications/PinK.app" "/Users/qa/projects/sample" 9222
```

```powershell
node connectors/scenarios/usage.mjs "D:\Apps\PinK\PinK.exe" "D:\QA\sample" 9222
```

分发包可用 `./runtime/node` 或 `.\runtime\node.exe` 替换 `node`。[示例](scenarios/usage.mjs)中的第一个调用方核对身份并完成收尾，第二个调用方重新连接、比对身份并读取工作台的 `document.readyState`。两次均限定 `attachOnly: true`。输出中的 `instance` 记录程序、工程、窗口号、PID 和启动时间，`workbench.mode` 应为 `attached`。页面加载状态只说明工作台文档的状态。

示例会建立真实调试连接、登记本轮使用记录、安装并移除编辑监听。Windows 可能恢复最小化窗口并切到前台。示例不编辑工程、不提交任务、不代答弹窗、不关闭产品。未开放端口或身份不符时，停止并人工核对。

## 在自己的执行器中使用

真实启动或接入前，`openPink` 会核对本机打包版的主程序和 `product.json`。macOS 的 `.app` 必须声明主程序 `PinK`，Windows 主程序须为 `PinK.exe`。安装目录可改名。元数据须有 `nameShort: "PinK"` 和非空的 `pinkVersion` 字符串。无需指定预期版本。离线预览时，macOS 可读取 Windows 安装信息。Windows 无法解析 `.app`，因为该步骤依赖 macOS 的 `PlistBuddy`。

从 TypeScript 源码的同级业务目录导入 `../connectors/index.js`。下例在已获准启动的测试环境中使用，只有找不到可连接实例且通过运行实例检查时才会启动指定安装。

```js
import { openPink } from "../connectors/index.js";

export async function observeProject(pink, project, taskId, signal) {
  const session = await openPink({ pink, project, taskId, signal, attachOnly: false });
  try {
    signal.throwIfAborted();
    const identity = await session.verify(true);
    return { mode: session.mode, identity };
  } finally {
    await session.finish(true); // 只读观察，即使读取失败也没有待恢复的业务操作。
  }
}
```

| 输入或返回值                           | 约定                                                                                                                          |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `pink`、`project`                      | 均为绝对路径。macOS 选打包的 `.app` 或包内主程序，Windows 选 `PinK.exe` 或安装目录。工程须为已存在的本地单文件夹。            |
| `port`、`attachOnly`                   | 端口为 1024 至 65535 的整数，默认 9222。省略 `attachOnly` 等同 `false`，允许启动。补核或交接时显式传 `true`，只连接已有实例。 |
| `taskId`、`signal`                     | 传可追溯的非空任务标识和 `AbortSignal`。信号用于接入阶段的取消检查。接入后的操作和停止由调用方管理，停止后仍要收尾。          |
| `onLaunch(info)`                       | 可选回调，记录进程和连接信息。此时还没有核对工作台。只有 `await openPink(...)` 成功后才能使用页面。                           |
| `pid`、`startedAt`、`mode`、`identity` | 本次进程号、启动标识、`started` 或 `attached`、已核验的安装与工程路径和窗口号。产品版本约束由调用方根据安装信息另行检查。     |
| `page`、`endpoint`                     | 当前会话的 Playwright 工作台页面和本机调试入口。只在本轮执行进程内使用。交接只传身份观察值，下一方重新调用 `openPink`。       |

### 使用和收尾

1. `await session.verify()` 重查使用权、工程、程序、窗口和人工操作。重要观察及每次输入前用 `await session.verify(true)` 额外核对进程启动时间和端口归属。接入器不会自动检查每条 Playwright 指令。工作台重载、可信编辑事件、未保存修改或可见对话框会阻止继续。人工保护也可能拦截自动化编辑，不能关闭监听来绕过。
2. 等待业务操作终态，恢复现场并清理调用方的连接。确认无未决影响时调用 `await session.finish(true)`。弹窗、窗口关闭或身份变化仍会导致本次核验失败，接入器会尝试断开并释放本轮占用。独立新任务需重新核验。
3. 提交结果不明或修改未确认恢复时调用 `await session.finish(false)`。使用记录保留，断开成功后抛出 `PINK_USAGE_UNRESOLVED`。若断开本身失败，报告实际错误。收尾只执行一次，不能再次调用来解除占用。
4. 同一用户目录下，同一安装一次只能由一个任务使用。业务未决或执行进程被强制终止留下的 `.active` 须按[同一安装的串行使用](../README.md#同一安装的串行使用)人工核对。不能依据超时或 PID 消失自动清除。

### 工作台弹窗阻塞

`openPink`、`session.verify(true)` 和 `session.finish(...)` 在检查工作台时都可能抛出入口导出的 `PinkDialogError`。编辑器和构建调用方可以记录发生阶段和 `error.code`，无需采集弹窗正文、按钮、路径或截图。只保留错误消息的日志也会包含方括号中的分类。

| `error.code`       | 判断依据和处理                                                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace-trust`  | 同一可见工作台弹窗内有盾牌图标和工作区信任帮助链接，或英文信任问题与“信任并继续”按钮对应。由操作人核实工程及文件来源，自行决定如何处理。该分类只说明遇到了信任提示。 |
| `workbench-dialog` | 其他可见弹窗、快速输入框，或判断依据不足。由操作人检查当前窗口。没有识别出信任提示也不能推断工程已获信任。                                                           |

两种情况都停止操作，不代答、不自动重试。若已取得会话，仍要收尾。复核时遇到弹窗后，即使弹窗消失，该会话也不能继续使用或交接。若收尾未确认，先按上节核对现场。检查只覆盖工作台文档，系统原生弹窗和内嵌页面需另行核对。

实机复验时，在独立测试环境分别保留一个工作区信任提示和一个普通快速输入框，分两次运行[只接已有实例的示例](#只接已有实例)。两次应分别报告上述分类，弹窗保持原状，产品仍运行。记录分类和处理阶段即可。

### 取消接入

在 `openPink` 返回会话前取消或失败，业务操作尚未开始。接入器会等待已发起的登记写入结束，尝试移除本轮编辑监听、断开连接并释放本轮占用。清理异常会报告给调用方，迟到的读取结果不会恢复接入。已经启动的 PinK 可能仍在运行。

如果已取得会话，取消信号不会在业务操作中途自动释放连接。调用方仍须按上节收尾。

### 独立任务与原实例交接

正常收尾留下的 `.last` 只作历史记录。手动重启后，独立新任务可重新核验当前实例，无需删除记录。`attachOnly: true` 仅禁止启动新进程。续接或补核原任务时，调用方还须像[交接示例](scenarios/usage.mjs)一样，在操作前对照原进程号、启动时间、程序、工程和窗口号，任何不符都要停止。

## 双端复验条件

在 macOS 和 Windows 各自记录候选包、Node 与 PinK 版本、工程和端口。用隔离工程验证一次受控启动和一次上述交接。核对两个调用方的进程启动标识、窗口号、程序和工程一致，连接各自释放，产品仍运行。另验同安装并发受阻、端口被其他进程占用、窗口或工程变化、未保存修改和弹窗均不会触发自动接管、重启或强关。最后安排真实业务调用方和独立观察调用方串行复验，分别保留结果与收尾证据。离线测试只覆盖模拟场景。
