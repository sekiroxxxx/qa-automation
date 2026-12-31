# 开发 PinK 编辑器用例

从[干净检出和工具版本](../../docs/pink-editor-onboarding.md#1-确认代码与工具)开始。在仓库根目录用 Node.js 24.2+ 和 npm 按[集合 CLI 的第一段命令](../../qa-workbench/examples/README.md)准备契约、PinK 构建插件和工作台宿主。只预览时无需桌面。要运行图形界面，另按[开发版说明](../../docs/pink-suite-acceptance.md#准备开发版)准备。

| 正式参考 | 预览和实机准备 |
| --- | --- |
| `editor.selection-sync@1` | [主相机与灯光](../../docs/pink-editor-exercise.md)，打开 `selfcheck.scene`，单选 Main Camera。下文保留原入口。 |
| `editor.duplicate-name-selection@1` | [同名节点切换](cases/duplicate-name-selection/README.md)，另备场景和元数据，按节点 ID 核对归属及本地 XYZ。含三个可移植集合。 |

两个用例都只接入已打开的专用实例。请分别准备初态，避免把需要不同活动场景的用例勾在同一步。编辑器单跑零构建。要衔接 Web，先明确同一工程、同一窗口和构建授权。

## 在现有链路增加一条用例

1. **先定判据。** 给材料独立的路径和版本。写下活动场景、起始选区、目标 ID、预期来源、反例和恢复条件。[同名节点的计划](cases/duplicate-name-selection/fixture.mjs)从已保存场景取值，界面读数只作为实际值。预览只读文件，冻结安装和材料摘要及逐项预期。
2. **实现并登记。** 在 `cases/<用例目录>/` 实现 `plan`、`run`，在 [catalog.mjs](cases/catalog.mjs) 登记唯一 ID、业务修订、参数、步骤、两个函数、材料摘要及证据路径。沿用 [节点操作](cases/selection.mjs)和[选区读取](shared/scene-selection.mjs)。确认检查器归属后再比较属性，不用预期值判断界面是否就绪。
3. **保留可复核的结果。** 参考[执行与收尾](cases/duplicate-name-selection/index.mjs)。输入前复核目标与材料。按原检查 ID 记录差异、受阻、未执行和未知。证据中的任务号、实例号、计划、检查、状态及使用权交接须与返回值一致。确认已发操作的结果后才恢复，恢复和释放分别记录，未决不重发。
4. **让交付物也能加载。** 把新增运行文件逐项放进 [package.json 的 files](package.json)。编辑器依赖同级 `pink-build/dist/connectors/`。场景、集合与使用说明另交。先核清旧任务，更新后重启宿主，核对实际插件路径和代码摘要；源码能加载不能证明随包齐全。
5. **固定输入。** 从[单跑](cases/duplicate-name-selection/fixtures/editor.json)复制一份集合 v1，换新集合 ID，保留 `pink-editor / editor`。为每个成员写入 `caseId`、`caseRevision`、唯一 `instanceId` 和参数。业务规则变化时更新用例修订，在新集合中显式选用，保留旧集合与历史。链路修订、用例修订、集合修订和稳定库修订各自记录。
6. **对齐材料。** 换场景时同步更新各集合对应步骤的 `materialIds`，例如 `["assets/new.scene", "assets/new.scene.meta"]`。两项须与登记函数 `materials(plan)` 返回的材料 ID 逐字一致，使用工程相对路径。若提示“预览范围、提交次数或材料不完整”，先检查是否还引用旧场景。核对导入后副本的场景根 ID 与元数据 UUID，再将两份文件的 SHA-256 与预览 `materials` 逐项比对。材料变化后重新预览。

交接时另附基础工程、场景及元数据、正反例与组合文件、启动和复验说明、相对路径摘要清单，注明源码提交、用例修订和对应包的构建号。按[材料目录约定](../../qa-workbench/scripts/RUNTIME.md#取得-pink-同名节点用例材料)提供新用例自己的入口和清单。组包不会自动收集这些材料。

按[同名节点说明](cases/duplicate-name-selection/README.md)对照正反例、错误修订和组合。工作台新建编辑器步骤有多例时需手选。旧草稿不自动变成新例，先保留草稿，再导入目标集合核对。只收到集合的同事需重新绑定本机环境。若不同步骤使用不同工程，按 [CLI 说明](../../qa-workbench/examples/README.md)用 `--step-environments` 按步骤 ID 指定完整环境，不能跨工程续接。

**换人复验**　给另一人同一提交、配套程序和材料摘要。让其换工程副本，独立核对预期，从桌面和 CLI 分别预览、获准后执行，定位失败并修改一处规则后再验。记录实际加载的版本、运行号、原件、恢复和释放情况。[换人核对](../../docs/qa-handoff.md#pink-编辑器开发交接)与 Mac、Windows 成品验收分别记录。

## 主相机与灯光的原入口

安装与选区准备见[参考步骤](../../docs/pink-editor-exercise.md)及[选区观察](../../examples/pink-editor/selection.md)。脱离源码树核对已安装插件和集合 CLI，见[内部运行目录](../../qa-workbench/scripts/RUNTIME.md)。

### 作为整轮中的一步

从仓库根目录使用[整轮命令](../../qa-workbench/scripts/suite.mjs)和[编辑器单跑](../../qa-workbench/examples/pink-editor-only.json)、[Web 单跑](../../qa-workbench/examples/pink-web-only.json)或[选区后构建](../../qa-workbench/examples/pink-suite.json)。本机另传独立数据目录、PinK 主程序绝对路径、工程副本真实路径和端口。先按下文构建依赖。以下为 macOS 终端预览示例。

```sh
node qa-workbench/scripts/suite.mjs --data "$QA_DATA" --suite qa-workbench/examples/pink-suite.json --executable "$PINK" --project "$PROJECT_COPY" --port 9222
```

可追加 `--version 0.0.2.4` 指定预期安装版本。使用整轮命令时，即使只有编辑器一步或未指定版本，也会记录预览时安装包内 `product.json` 的 `pinkVersion`、清单摘要和可取得的提交号。操作前发现清单变化须重新预览。这份依据只能证明磁盘安装信息。下方旧单跑命令仍可只用场景文件预览。若在取得会话前停止，确认零输入且清理成功后可另行预览，不能沿用原任务继续操作。

实机前确认主相机已单选、检查器可见、场景在活动编辑组，已退出预览且无未保存改动，工程引擎和 Web Desktop 可用。只在获准时追加 `--run`，核对整轮后输入 `RUN`。组合的第二步仅接续上一步的进程和窗口。Web 单跑可自行启动产品。调试关闭和 MD5 开启同组提交一次，正常结束保留这两项。请使用可恢复副本。

在组合文件副本中仅把第一步选区用例的 `parameters` 改为 `{"middleExpectedY":999}` 即可复验中间失配。**组合反例在恢复、释放和身份均核实后仍会提交一次独立构建。** 只想观察选区错误时请使用编辑器单跑副本。查看原记录用 `--data "$QA_DATA" --view <整轮号>`，受理不明时查原轮次，禁止重发。

用例登记见 [cases/catalog.mjs](cases/catalog.mjs)，选择与等待见 [cases/selection.mjs](cases/selection.mjs)。每个成员有独立实例编号。预览从文件取预期并冻结材料摘要。运行时核对已安装的用例修订、证据归属与真实操作结果。单例证据路径沿用下文约定，同一步内多例各自使用 `items/<序号>/` 子目录。

### 只做这一条用例的验证

使用 Node.js 24.2+ 和各包已按锁文件安装的依赖。从仓库根目录构建契约、PinK 连接器与宿主，再运行隔离检查。

```sh
npm --prefix contracts/automation run build
npm --prefix plugins/pink-build run build
node qa-workbench/scripts/build.mjs --host-only
node --experimental-test-module-mocks --test qa-workbench/tests/editor-selection.mjs
```

定向检查经过插件发现、预览、确认、执行、归档和关闭执行器后的回看。测试进程显式模拟连接和面板读数，生产请求不能选择模拟。它不代替实际点击与现场保护验收。

### 预览与确认

准备独立测试工程和全新数据目录，用绝对路径填写环境变量。不要把数据目录放进项目或插件目录。默认只读取副本文件生成计划。

```sh
node qa-workbench/scripts/editor-selection.mjs --data "$QA_DATA" --executable "$PINK" --project "$PROJECT_COPY" --port 9222
```

获得实机许可并准备好已有测试实例后，给同一命令加 `--run`。本轮预览打印后，核对目标和九个预期，输入 `RUN` 才会接入。反例仅追加 `--middle-expected-y 999`。中途失败时先查本轮操作记录，禁止凭超时重发。若需停止，按一次 Ctrl+C 并等待收尾。恢复、原文件不变和使用权释放分别判定。反例应仅第二步 Y 不符，第三步仍核对，收尾通过，整轮失败。

### 回看原记录

```sh
node qa-workbench/scripts/editor-selection.mjs --data "$QA_DATA" --view "$TASK_ID"
```

无需接入产品。数据目录中的 `automation/pink-editor/<任务号>/record.json` 保留当时的请求、预览、结论与证据摘要，`selection/result.json` 保留同轮场景依据、逐步观察和收尾。请保留整个数据目录及本机确认凭据。回看返回原始结论和当前核对结果。证据丢失或内容变化时，曾经通过的原记录不被改写，当前核对不能通过。仅凭导入文件不能取得现场操作权。

每次命令使用独立的宿主进程。来源凭据中的 `pluginSource.codeDigest` 识别插件入口和用例，`pluginVersion` 另含场景读取器和已构建连接器的摘要。运行过程中不要更换代码。替换后重新执行命令并重新预览。该标识不涵盖 Playwright 等完整运行环境，也不能保证加载期间并发替换的一致性。若终报写入失败，回看会尝试读取同一任务的 `archive-failure.json`，不能据此认定用例通过或重新派发。
