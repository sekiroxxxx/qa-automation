# PinK 层级选区与属性同步

这是一个通过工作台正式宿主运行的编辑器用例。它不启动 PinK，不提交构建，也不需要平台或构建类别。桌面开发版操作见[PinK 集合验收](../../docs/pink-suite-acceptance.md)。安装条件和人工准备见[练习说明](../../docs/pink-editor-exercise.md)及[选区观察](../../examples/pink-editor/selection.md)。

脱离源码树核对已安装插件和集合 CLI，见[内部运行目录](../../qa-workbench/scripts/RUNTIME.md)。编辑器与同目录的 PinK 构建插件共用连接器。

## 作为整轮中的一步

从仓库根目录使用[整轮命令](../../qa-workbench/scripts/suite.mjs)和[编辑器单跑](../../qa-workbench/examples/pink-editor-only.json)、[Web 单跑](../../qa-workbench/examples/pink-web-only.json)或[选区后构建](../../qa-workbench/examples/pink-suite.json)。本机另传独立数据目录、PinK 主程序绝对路径、工程副本真实路径和端口。先按下文构建依赖。以下为 macOS 终端预览示例。

```sh
node qa-workbench/scripts/suite.mjs --data "$QA_DATA" --suite qa-workbench/examples/pink-suite.json --executable "$PINK" --project "$PROJECT_COPY" --port 9222
```

可追加 `--version 0.0.2.4` 指定预期安装版本。使用整轮命令时，即使只有编辑器一步或未指定版本，也会记录预览时安装包内 `product.json` 的 `pinkVersion`、清单摘要和可取得的提交号。操作前发现清单变化须重新预览。这份依据只能证明磁盘安装信息。下方旧单跑命令仍可只用场景文件预览。若在取得会话前停止，确认零输入且清理成功后可另行预览，不能沿用原任务继续操作。

实机前确认主相机已单选、检查器可见、场景在活动编辑组，已退出预览且无未保存改动，工程引擎和 Web Desktop 可用。只在获准时追加 `--run`，核对整轮后输入 `RUN`。组合的第二步仅接续上一步的进程和窗口。Web 单跑可自行启动产品。调试关闭和 MD5 开启同组提交一次，正常结束保留这两项。请使用可恢复副本。

在组合文件副本中仅把第一步选区用例的 `parameters` 改为 `{"middleExpectedY":999}` 即可复验中间失配。**组合反例在恢复、释放和身份均核实后仍会提交一次独立构建。** 只想观察选区错误时请使用编辑器单跑副本。查看原记录用 `--data "$QA_DATA" --view <整轮号>`，受理不明时查原轮次，禁止重发。

用例登记见 [cases/catalog.mjs](cases/catalog.mjs)，选择与等待见 [cases/selection.mjs](cases/selection.mjs)。每个成员有独立实例编号。预览从文件取预期并冻结材料摘要。运行时核对已安装的用例修订、证据归属与真实操作结果。单例证据路径沿用下文约定，同一步内多例各自使用 `items/<序号>/` 子目录。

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
