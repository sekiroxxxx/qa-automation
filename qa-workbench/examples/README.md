# PinK 集合执行

桌面开发版、本机联调服务与命令行共用工作台宿主。当前集合支持 PinK 编辑器和构建。运行需要 Node 24.2+，各包按锁文件安装依赖。按顺序在仓库根目录准备。

```sh
npm --prefix contracts/automation run build
npm --prefix plugins/pink-build run build
node qa-workbench/scripts/build.mjs --host-only
node --experimental-test-module-mocks --test qa-workbench/tests/suite-execution.mjs
node --experimental-test-module-mocks --test qa-workbench/tests/suite-workbench.mjs
```

定向检查在隔离目录使用真实业务预览、宿主和归档。工作台检查还会加载编译后的主进程和预加载入口，使用临时本机联调服务，模拟 Electron 窗口与 IPC。检查不启动 PinK，也不代替真实界面和产品验收。

## 准备和预览

按[编辑器材料说明](../../docs/pink-editor-exercise.md)准备独立测试工程副本和已保存的测试窗口。打开 selfcheck.scene，展开层级并单选 Main Camera。请确认工程适用于 Web Desktop、没有未保存输入或活动任务。仅使用有权操作的实例。Mac 可选 PinK 的 `.app` 或包内的 `Contents/MacOS/PinK`，Windows 使用 `PinK.exe`。宿主在预览前统一解析程序和工程的真实路径。请按预览中的实际绑定核对。数据目录须独立于工程、插件和个人目录。

```sh
node qa-workbench/scripts/suite.mjs --data "$QA_DATA" \
  --suite qa-workbench/examples/pink-suite.json \
  --executable "$PINK" --project "$PROJECT_COPY" --port 9222
```

默认只预览。指定 `--version 0.0.2.4` 时，编辑器和构建步骤均须核验该安装版本。版本为空、与安装不符或执行器不支持核验时拒绝预览。每次调用独立预览。核对实际目录、修订、预期、影响和次数。要执行，加 `--run` 并在该轮终端中输入 `RUN`。该轮预览的 `confirmation.requestId` 即运行号。

Ctrl+C 请求停止后请等收尾。若接入期间取消，未执行操作且确认清理成功，整轮显示 `stopped`，允许另起关联复验。没有实例身份时不能接续。若清理尚未确认，整轮显示 `unknown`，请按原运行号核对，不要重新派发。两种情况均不启动下一步。

| 集合文件 | 预期 |
| --- | --- |
| [pink-editor-only.json](pink-editor-only.json) | 仅接入已有实例，三次选区及收尾共九项，零提交 |
| [pink-web-only.json](pink-web-only.json) | 独立构建可启动产品。关闭调试、启用 MD5，两个字段同组，一次 Web Desktop 提交，正常结束保留末组设置 |
| [pink-suite.json](pink-suite.json) | 先编辑器检查，再仅接入前一步同一进程、窗口和工程完成构建，合计一次提交 |

反例在集合副本中把首步选区成员的 `parameters` 改为 `{"middleExpectedY":999}`。预期第二步 Y 失败，第三步和收尾完成后仍构建，整轮保留失败。更换窗口、未决或释放未知均禁止接续。执行器判定内部操作和提交次数。未核验产物内容和启动运行。

## 查询与复验

```sh
node qa-workbench/scripts/suite.mjs --data "$QA_DATA" --list
node qa-workbench/scripts/suite.mjs --data "$QA_DATA" --view "$RUN_ID"
node qa-workbench/scripts/suite.mjs --data "$QA_DATA" --recover "$RUN_ID"
```

`--view` 不加载业务插件，`--recover` 允许按原请求向当前已核实来源的插件查受理记录。二者都不会重发或接管旧任务。保留整个数据目录，含 `plugins/.suite-runs`、宿主启动账本和 `automation/<插件>/<任务号>` 原档案。报告分别列出原判、当前证据核验及可否安全继续。缺必要结果或错配不能通过。仅整轮通过退出码为 0，预览和列举成功也返回 0。

复验请从集合副本中移除已完成且无须再执行的步骤，只保留受影响的步骤及必要依赖。显式指定 `--repeat-of "$RUN_ID"`，重新预览并确认。若删去续接来源，先核对是否授权变成独立构建。该参数只关联原轮，仍会执行副本内所有已确认步骤。原轮已核实收尾但文件后来丢失时可显式复验。整轮缺终报、受理或现场未决时只能查原记录、人工核实，本入口不会补写整轮终态或由其派生复验。没有自动续跑和自动重试。

## 工作台接入

开发版默认从仓库的 `plugins` 目录加载，已保存的执行器目录优先。两条 PinK 链路都需要构建后的连接器。普通浏览器预览没有本机执行能力。工作台移除执行器后，保留原数据目录和输出目录即可回看历史，不恢复控制权。

仅交换集合 JSON。新一轮用本机绑定重新预览，界面和命令行不能交换确认凭据。只有 `suiteStartRejection(error)` 返回明确原因时才可将启动标为未受理。超时或响应丢失时请按原请求号查询，不能自动重新派发。

`automationHandlers` 暴露 `previewSuite({requestId,draftId,inputRev,suite,environment,repeatOf?})`、`startSuite(plan.confirmation)`、`listSuiteRuns()`、`suiteDetail(runId)`、`stopSuite(runId,hostId)`。请求号用新 UUID，确认重传沿用原凭据。同草稿修改后推进 inputRev 重新预览，执行中可另编辑下一轮。环境绑定提供规范程序、工程和数字端口。UI 应校验响应仍对应当前草稿。临时集合无需入库，固定修订引用在更新时显式改副本。编辑器和构建用已安装静态定义，旧 Creator 动态定义和独立入口仍走原逻辑。

步骤 `requires` 仅引用已在前面的步骤，要求原判通过。可选 `followStepId` 要求续接紧邻前一步已核验实例，允许安全的断言失败。集合只保存业务参数和材料要求。当前仅支持一个本机环境，按序执行。新增同类检查从[编辑器用例登记](../../plugins/pink-editor/cases/catalog.mjs)或[构建字段](../../plugins/pink-build/README.md)开始。
