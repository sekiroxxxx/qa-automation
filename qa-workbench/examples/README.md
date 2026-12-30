# PinK 集合执行

桌面开发版、本机联调服务与命令行共用工作台宿主。当前集合支持 PinK 编辑器和构建。已有[内部运行目录](../scripts/RUNTIME.md)时跳过编译，从该目录用 `./runtime/node app/scripts/suite.mjs` 替换下文的 `node qa-workbench/scripts/suite.mjs`，Windows 使用 `.\runtime\node.exe`，集合文件另传绝对路径。

使用源码时，在仓库根目录用 Node.js 24.2+ 按顺序准备。

```sh
npm --prefix contracts/automation ci
npm --prefix contracts/automation run build
npm --prefix plugins/pink-build ci
npm --prefix plugins/pink-build run build
npm --prefix qa-workbench ci
node qa-workbench/scripts/build.mjs --host-only
```

以下源码开发检查可选。工作台检查还会加载 Creator 执行器，需要先装好它的依赖。只预览 PinK 或查历史可跳过本段。

```sh
npm --prefix plugins/creator-build ci
node --experimental-test-module-mocks --test qa-workbench/tests/suite-execution.mjs
node --experimental-test-module-mocks --test qa-workbench/tests/suite-workbench.mjs
```

定向检查在隔离目录使用真实业务预览、宿主和归档。工作台检查还会加载编译后的主进程和预加载入口，使用临时本机联调服务，模拟 Electron 窗口与 IPC。检查不启动 PinK，也不代替真实界面和产品验收。

## 准备和预览

下面的 shell 示例中，`QA_DATA` 是独立数据目录，`PINK` 是实际安装路径，`PROJECT_COPY` 是[测试工程副本](../../docs/pink-suite-acceptance.md#准备同一份输入)。路径使用绝对路径，数据和输出放在安装、插件和工程目录之外。Mac 可选 PinK 的 `.app` 或包内的 `Contents/MacOS/PinK`，Windows 使用 `PinK.exe`。实际执行编辑器步骤前，打开副本中的 `assets/selfcheck.scene`，展开层级并单选 Main Camera，显示检查器。确认有权操作该实例，工程适用于 Web Desktop，没有未保存输入或活动任务。

```sh
node qa-workbench/scripts/suite.mjs --data "$QA_DATA" \
  --suite qa-workbench/examples/pink-suite.json \
  --executable "$PINK" --project "$PROJECT_COPY" --port 9222
```

默认只预览。`--version` 可省略。指定 `--version 0.0.2.4` 时，编辑器和构建步骤均须核验该安装版本。显式传入空值、版本不符或执行器不支持核验时拒绝预览。每次调用独立预览。核对实际目录、修订、预期、影响和次数。要执行，加 `--run` 并在该轮终端中输入 `RUN`。该轮预览的 `confirmation.requestId` 即运行号。

Ctrl+C 请求停止后请等收尾。若接入期间取消，未执行操作且确认清理成功，整轮显示 `stopped`，允许另起关联复验。没有实例身份时不能接续。若清理尚未确认，整轮显示 `unknown`，请按原运行号核对，不要重新派发。两种情况均不启动下一步。

| 集合文件 | 预期 |
| --- | --- |
| [pink-editor-only.json](pink-editor-only.json) | 仅接入已有实例，三次选区及收尾共九项，零提交 |
| [pink-web-only.json](pink-web-only.json) | 独立构建可启动产品。关闭调试、启用 MD5，两个字段同组，一次 Web Desktop 提交，正常结束保留末组设置 |
| [pink-suite.json](pink-suite.json) | 先编辑器检查，再仅接入前一步同一进程、窗口和工程完成构建，合计一次提交 |

反例在集合副本中把首步选区成员的 `parameters` 改为 `{"middleExpectedY":999}`。预期第二步 Y 失败，第三步和收尾完成后仍构建，整轮保留失败。更换窗口、未决或释放未知均禁止接续。执行器判定内部操作和提交次数。未核验产物内容和启动运行。

## 不同步骤绑定不同工程

集合 v1 仍只传业务步骤。程序、工程、端口、版本和材料位置在本机填写。命令行原有参数提供默认环境。可另加 `--step-environments "/absolute/path/local.json"`，文件直接以集合里的 `stepId` 为键。例如在选区单跑集合的副本里复制该步骤，把新步骤命名为 `beta`（修改 `stepId`），两个步骤保持独立。原步骤沿用默认环境，新步骤读取以下完整环境。

```json
{
  "beta": {
    "executable": "/Applications/PinK.app",
    "projectPath": "/absolute/path/project-b",
    "port": 9342
  }
}
```

Windows 可使用 `C:/Apps/PinK/PinK.exe` 和 `D:/Projects/project-b`。每项须有程序、工程绝对路径和数字端口。可选的 `version` 与 `materialsPath` 也只取该项，不继承默认值。只有声明支持材料清单的业务才接收该路径。编辑器直接读对应工程的场景和元数据。

换序后按步骤编号核对预览中的目标、材料摘要和预期。复验子集只保留对应的本机绑定，多余编号会被拒绝。跨工程不可强制续接，单纯要求前一步成功可用 `requires`。绑定不负责启动第二个编辑器或切换工程，执行前须具备两个可独立接入的现场。可用 `node --experimental-test-module-mocks --test qa-workbench/tests/suite-bindings.mjs` 离线检查宿主和命令行，检查使用模拟的选区窗口。

## 查询与复验

沿用原数据目录。先列出记录，再用完整运行号设置 `RUN_ID`。以下命令分别使用。

```sh
node qa-workbench/scripts/suite.mjs --data "$QA_DATA" --list
node qa-workbench/scripts/suite.mjs --data "$QA_DATA" --view "$RUN_ID"
node qa-workbench/scripts/suite.mjs --data "$QA_DATA" --recover "$RUN_ID"
```

- `--list` 的标准输出是可读记录数组。单份坏档的文件名和原因写到标准错误，原件保留。即使返回 `[]` 也要看告警。目录读取报错时先检查路径和权限。
- `--view` 无须加载插件。分别核对原判与当前证据。整轮文件损坏时保留 `plugins/.suite-runs/` 下的原件，交维护者核对。只有整轮文件、缺少任务原件时，原判仍可见，当前核验可能为未知。
- `--recover` 先查原记录。仅在整轮可读、某步受理未明且没有任务引用时，才尝试向原执行器核对。需匹配原入口、版本、代码摘要、已记录的工作台构建号及输出位置。不会补齐损坏的整轮文件、接管窗口或重发任务。

保留整个数据目录，包括 `plugins/.starts-v1/`、`plugins/.task-origins-v1/` 及默认的 `automation/<插件>/<任务号>/`。使用自定义输出时也保留原目录。列举和预览成功返回 0。查看报告时仅整轮通过返回 0，其他情况请读报告和错误提示。

整轮缺终报、受理或收尾未明时，只核对原请求。原轮已核实收尾、后续丢失部分证据时，可按 `canRepeat` 判断是否能准备复验。先在集合副本中只保留需要的步骤和必要依赖，再给预览命令加 `--repeat-of "$RUN_ID"`。它只关联来源，不筛选步骤。仅保留 Web 时需移除失效的续接和依赖引用，另行确认独立启动和提交权限。执行前重新核对插件、环境和提交次数，再明确确认新计划。

## 工作台接入

开发版默认从仓库的 `plugins` 目录加载，已保存的执行器目录优先。两条 PinK 链路都需要构建后的连接器。普通浏览器预览没有本机执行能力。工作台移除执行器后，保留原数据目录和输出目录即可回看历史，不恢复控制权。

仅交换集合 JSON。新一轮用本机绑定重新预览，界面和命令行不能交换确认凭据。只有 `suiteStartRejection(error)` 返回明确原因时才可将启动标为未受理。超时或响应丢失时请按原请求号查询，不能自动重新派发。

`automationHandlers` 的 `listSuiteHistory()` 返回 `{ rows, issues }`。只用 `rows` 识别轮次，`issues` 中的 `fileName` 和 `reason` 仅供定位。旧接口 `listSuiteRuns()` 仍返回正常记录数组。仅在宿主不支持新接口时回退，读取失败要显示错误。

用 `previewSuite({requestId,draftId,inputRev,suite,environment,stepEnvironments?,repeatOf?})` 预览，`startSuite(plan.confirmation)` 确认，`suiteDetail(runId)` 查详情，`stopSuite(runId,hostId)` 请求停止。新请求用新 UUID。同草稿修改后推进 `inputRev` 重新预览。UI 用 `resolveStepEnvironment(input, stepId)` 核对步骤环境和当前草稿。临时集合无需入库。稳定库来源修订、用例定义修订和执行器版本分别记录，更新时显式改副本。

步骤 `requires` 仅引用已在前面的步骤，要求原判通过。可选 `followStepId` 要求续接紧邻前一步已核验实例，允许安全的断言失败。集合只保存业务参数和材料要求，按序执行。新增同类检查从[编辑器用例登记](../../plugins/pink-editor/cases/catalog.mjs)或[构建字段](../../plugins/pink-build/README.md)开始。
