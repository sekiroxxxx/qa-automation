# PinK 构建自动化使用指南

在解压后的独立包根目录操作。选择与本机系统和架构匹配的包，保留完整目录。包内已含 Node 和依赖，无需安装开发工具。你可以用现有字段编写配置检查和构建用例。新增控件操作或判定规则需要在源码中开发。

## 先预览

将 [configuration.json](examples/configuration.json) 和 [web-desktop-build.json](examples/web-desktop-build.json) 复制到包外的工作目录。保留原示例，在副本中填写以下三项，文件保存为 UTF-8。

| 字段                 | 填写内容                                                                                                  |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| `target.executable`  | PinK 的绝对路径，例如 `/Applications/PinK.app` 或 `D:/Apps/PinK/PinK.exe`。Windows 的 JSON 路径可用正斜杠 |
| `target.projectPath` | 可丢弃的本地测试工程绝对路径，工程根目录含 `package.json`。真实构建还需要可用场景、引擎和 Web 桌面平台    |
| `target.version`     | 测试要求的 PinK 版本，按安装包 `product.json` 的 `pinkVersion` 核对。省略此键会取消版本限制               |

下面用包外的 `PinK QA` 目录存放请求和输出，请替换成你的路径。两条命令分别列出可用字段、预览配置检查，均不连接 PinK。

**macOS**

```sh
./runtime/node ./dist/cli/index.js describe
./runtime/node ./dist/cli/index.js preview "/Users/qa/PinK QA/configuration.json" "/Users/qa/PinK QA/output"
```

**Windows PowerShell**

```powershell
.\runtime\node.exe .\dist\cli\index.js describe
.\runtime\node.exe .\dist\cli\index.js preview "D:\PinK QA\configuration.json" "D:\PinK QA\output"
```

把请求文件名换成 `web-desktop-build.json` 再预览。逐项核对终端输出的 `items`、`expectedItems` 和 `plannedSubmissions`。两个原始示例都应有 `canStart=true` 且每项为 `ready`。部分受阻情况仍能启动报告流程，单看 `canStart` 无法确认用例就绪。

| 请求     | 运行前约定的预期                | 条目和计划提交  | 必须检查                                                             |
| -------- | ------------------------------- | --------------- | -------------------------------------------------------------------- |
| 配置检查 | Web 桌面关闭调试                | 1 项，0 次      | 回读调试值并恢复初态                                                 |
| 构建     | Web 桌面关闭调试、开启 MD5 缓存 | 1 组 2 项，1 次 | 每个字段的回读、入队参数和终态参数，同一任务成功、成功卡片及配置恢复 |

## 改写用例

1. 在 `describe` 的 `chains` 中找 `id=build`，核对 `revision`、`cases` 中的字段、适用平台和参数类型。先写下预期值与失败条件，再填写请求。遇到旧修订，先核对定义差异再修改 `collection.revision`。
2. 复制配置示例，换新 `requestId` 和标题。在 `collection.cases` 数组中保留原有调试项，用逗号分隔并追加下面的成员。每个成员使用唯一的 `instanceId`，布尔值不加引号。

   ```json
   { "instanceId": "md5", "caseId": "field.md5Cache", "parameters": { "value": true } }
   ```

3. 预览新副本，应显示两项、零次提交，每项均要求 `readback` 和 `restore`。用另一份副本故意填错版本，预览应拒绝。若仍然通过，检查请求路径与版本字段，停止执行。
4. 要测试构建，使用构建示例的显式分组。保留空的 `collection.cases`，修改 `collection.groups[0].members` 中的目标值和相应标题，再预览。组内同一字段只能设置一次。将 MD5 目标改为 `false` 时，实际回读或任务参数仍为 `true` 就应失败。仅把未分组的配置请求改成 `build` 可能保留本次设置。

## 真实执行

确认工程可丢弃、当前无人操作、工作已保存、引擎与目标平台就绪后，再把已核对命令中的 `preview` 换为 `run`。**每次 run 都会重新读取请求、生成新计划并立即执行。** 配置模式会操作真实界面并尝试恢复。构建模式会提交真实构建，单独确认范围后再执行。遇到信任提示或弹窗，先由操作人核实现场。

## 查看结果与换人复验

按本次 `run` 输出的任务 `id` 打开输出目录下的 `pink-build/<id>/`。独立预览有自己的目录。原生构建任务号与 CLI 任务号分开记录。

| 文件                           | 如何核对                                                                                                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request.json`、`preview.json` | 前者的 `request` 是当轮请求，`preview` 是公共预览。后者是原生启动计划，核对安装、工程和执行范围                                                                         |
| `record.json`                  | 核对 `task.lifecycle`、`task.outcome` 和 `task.items[].checks`。构建示例应在 `task.groups[0].nativeTasks` 看到唯一成功任务。按 `artifacts` 的相对路径打开原生结果和报告 |
| `execution.log`                | 找到最早失败阶段，与终端错误、任务回执及恢复情况对照。若启动前就失败，可能只有终端诊断                                                                                  |

本例要求 `finished`、`passed` 且必要检查完整。缺少同一任务的成功卡片、恢复失败或证据不明，均不能判为通过。构建结果不覆盖产物内容和运行效果。

保留原请求、工程初态、包和产品版本、任务号、预期与实际差异。交接前清理分享副本中的私人信息，不传口令或签名材料。接手人使用同版本包和等价的隔离工程，复制原始请求或提取 `record.json` 的 `request` 对象。不要把整份归档或预览当作请求。换新请求编号和本机路径，重新预览，再对照两轮检查和任务回执。原任务未决时先核对原回执，不重复提交。

## 同一安装的串行使用

上一轮完成收尾后，下一轮可以重新连接同一实例。接入器会核对程序、进程启动身份、工程、调试端口及窗口。[交接示例](connectors/scenarios/usage.mjs)仅连接已打开调试端口的实例，按顺序建立并释放两次真实连接。需要单独检查交接时，用包内 Node 运行这个文件，依次传入安装绝对路径、工程绝对路径和端口（默认 9222）。它不会提交构建，Windows 可能将窗口切到前台。

遇到占用、未保存修改、断连或身份不符时，保留用户目录下的 `.pink-build/uses/` 记录和任务现场。不要删除占用记录、强关或反复重启产品。手动重启后的实例不能证明原任务结果。先让原操作人确认队列、任务和现场均已收尾，再安排下一轮。
