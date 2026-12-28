# PinK 层级选区与属性同步

这是一个通过工作台正式宿主运行的编辑器用例。它不启动 PinK，不提交构建，也不需要平台或构建类别。工作台图形界面保持原有入口。安装条件和人工准备见[练习说明](../../docs/pink-editor-exercise.md)及[选区观察](../../examples/pink-editor/selection.md)。

## 只做这一条用例的验证

使用 Node.js 24.2+ 和各包已按锁文件安装的依赖。从仓库根目录构建契约、PinK 连接器与宿主，再运行隔离检查。

```sh
npm --prefix contracts/automation run build
npm --prefix plugins/pink-build run build
node qa-workbench/scripts/build.mjs --host-only
node --experimental-test-module-mocks --test qa-workbench/tests/editor-selection.mjs
```

定向检查经过插件发现、预览、确认、执行、归档和关闭执行器后的回看。测试进程显式模拟连接和面板读数，生产请求不能选择模拟。它不代替实际点击与现场保护验收。

## 预览与确认

准备独立测试工程和全新数据目录，用绝对路径填写环境变量。不要把数据目录放进项目或插件目录。默认只读取副本文件生成计划。

```sh
node qa-workbench/scripts/editor-selection.mjs --data "$QA_DATA" --executable "$PINK" --project "$PROJECT_COPY" --port 9222
```

获得实机许可并准备好已有测试实例后，给同一命令加 `--run`。本轮预览打印后，核对目标和九个预期，输入 `RUN` 才会接入。反例仅追加 `--middle-expected-y 999`。中途失败时先查本轮操作记录，禁止凭超时重发。若需停止，按一次 Ctrl+C 并等待收尾。恢复、原文件不变和使用权释放分别判定。反例应仅第二步 Y 不符，第三步仍核对，收尾通过，整轮失败。

## 回看原记录

```sh
node qa-workbench/scripts/editor-selection.mjs --data "$QA_DATA" --view "$TASK_ID"
```

无需接入产品。数据目录中的 `automation/pink-editor/<任务号>/record.json` 保留当时的请求、预览、结论与证据摘要，`selection/result.json` 保留同轮场景依据、逐步观察和收尾。请保留整个数据目录及本机确认凭据。回看返回原始结论和当前核对结果。证据丢失或内容变化时，曾经通过的原记录不被改写，当前核对不能通过。仅凭导入文件不能取得现场操作权。

每次命令使用独立的宿主进程。来源凭据中的 `pluginSource.codeDigest` 识别插件入口和用例，`pluginVersion` 另含场景读取器和已构建连接器的摘要。运行过程中不要更换代码。替换后重新执行命令并重新预览。该标识不涵盖 Playwright 等完整运行环境，也不能保证加载期间并发替换的一致性。若终报写入失败，回看会尝试读取同一任务的 `archive-failure.json`，不能据此认定用例通过或重新派发。
