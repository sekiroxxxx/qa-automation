# QA 工作台与集合命令

## 使用集成候选

完整解压带 `integrated` 的 ZIP。**如需移动，请移动整个解压目录。** macOS 保持 `QA Workbench.app` 内部结构完整，Windows 保持 `QA-Workbench.exe` 与同级 `resources` 等文件的相对位置。不要单独移出运行根目录。

退出旧工作台后，macOS 打开 `QA Workbench.app`，Windows 打开 `QA-Workbench.exe`。默认进入 Creator，详见同目录的 `Creator使用说明.md`。切换到 PinK 后可使用编辑器检查和构建。被测产品另备。

使用命令行时，在终端进入下表中的运行根目录，按「检查运行目录并预览」操作。无需全局 Node 或源码目录。

| 平台 | 解压目录下的运行根目录 | 配套程序 |
| --- | --- | --- |
| macOS | `QA Workbench.app/Contents/Resources` | `./runtime/node` |
| Windows | `resources` | `.\runtime\node.exe` |

### 核对或切回随包环境

工作台沿用已保存的设置。打开顶栏「执行环境」，Creator 加载失败页也可点「查看执行环境」。对照本次启动的执行器目录、Node 和下方随包路径。展开「实际加载的执行器」核对入口、随包或外置标记、工作台构建号和代码摘要。已选路径不代表加载成功。

- 保留外置选择时取消即可。需要切回本版时，先等任务和窗口操作收尾。若有未决，回原入口核对原请求，勿重新发起。
- 确认目标是上表同一运行根目录下的 `plugins` 和配套 Node 后，点「确认使用随包环境」。工作台核验整套目录后一起保存两个路径。**退出并重新打开工作台后生效**。本次会话不变，个人数据、测试输出和历史不搬迁。若目标缺件或混装，保留原设置，重新取得完整目录。独立工作台及未附整套校验器的配套包不提供此切换。
- 重开后再次核对实际来源。Creator 在已添加版本的「工程设置 → 执行器信息」看入口、版本、构建号和摘要。PinK 在本次预览的每一步展开「修订、材料与执行器来源」查看入口、版本、随包标记与摘要。历史报告只说明原轮来源。集合命令按所用运行目录加载，不读取桌面切换结果。

### 选择数据目录与回看原轮

桌面默认使用原有本机数据目录，在顶栏「执行环境」查看「本机数据」和「测试输出」。命令行每次都要传 `--data`，不读取桌面偏好或 `QA_DATA_DIR`。以下示例在每个终端都把 `$qa` 设为同一个测试目录的绝对路径。选择安装目录和工程之外的位置，先建好 `desktop` 和 `cli` 两个子目录。Windows 按上表使用 `.\runtime\node.exe`。

- **分开验证**　退出旧工作台后，在解压目录用单独的终端启动桌面。macOS 使用 `QA_DATA_DIR="$qa/desktop" "./QA Workbench.app/Contents/MacOS/QA-Workbench"`。Windows PowerShell 先执行 `$env:QA_DATA_DIR = Join-Path $qa 'desktop'`，再执行 `& '.\QA-Workbench.exe'`。在运行根目录调用集合命令时传 `--data "$qa/cli"`。两个目录各自保存记录，重开时沿用对应路径。
- **跨入口回看**　用桌面实际数据目录作为 `--data` 的值，例如从运行根目录执行 `./runtime/node app/scripts/suite.mjs --data "$qa/desktop" --list`，再把 `--list` 换成 `--view 原运行号`。要在桌面回看 CLI 的记录，待当前任务收尾后退出工作台，将 `QA_DATA_DIR` 设为原 CLI 使用的目录再启动。不要追加 `plugins` 或 `automation`。命令行固定到该目录下的 `automation` 查找任务证据，若桌面改过测试输出目录，请回原桌面核对。共享记录不转移控制权，未决时只核对原请求，不重新派发。

### 取得 PinK 同名节点用例材料

请向交付人一并取得 ZIP 旁的独立材料目录。目录名取 ZIP 文件名去掉 `.zip` 后加 `-materials`，例如 `candidate.zip` 对应 `candidate-materials/`。材料由交付人另行配制，单独出包不会生成。不要将材料并入运行目录或 Creator 独立包。

1. 解压目录的 `使用说明.md` 是本说明，另有 `Creator使用说明.md`。对照 ZIP 同级的摘要和材料根目录 `materials.json` 中的 `zipSha256`、`materialsSha256`，核对 ZIP 和 `materials.sha256` 本身。确认 `buildId` 与解压目录 `build-info.json`、工作台随包目标、配套程序核验输出一致。材料的 `caseId` 为 `editor.duplicate-name-selection`，`caseRevision` 为字符串 `"1"`。核对三个集合中编辑器步骤和实际预览的用例编号、修订与之相同。
2. 在材料根目录核对 `materials.sha256` 列出的十份文件。macOS 使用 `shasum -a 256 -c materials.sha256`，Windows PowerShell 用 `Get-FileHash -Algorithm SHA256 -LiteralPath '清单中的相对路径'` 逐份比对。缺件或版本、摘要不符时请交付人补齐同批材料，先不要执行。
3. 从**材料根目录**打开 `plugins/pink-editor/cases/duplicate-name-selection/README.md`，按说明用 `plugins/pink-build/fixtures/failure-continuation/project/` 基础工程和用例 `fixtures/` 中的场景、元数据准备独立工程副本。保留原件。三个集合为同一 `fixtures/` 下的 `editor.json`、`editor-stale-y.json` 和 `web.json`。其中 `web.json` 是选区后续接 Web 的组合。运行命令时切回上表的**运行根目录**，使用集合与工程副本的绝对路径。

## 研发单独生成内部运行目录

从仓库根目录用对应平台的 Node.js 24.2+、npm 和已缓存的锁定依赖生成。下例的父目录须存在，目标目录须位于仓库外且尚不存在。

```sh
node qa-workbench/scripts/stage-runtime.mjs "/absolute/path/resources"
node qa-workbench/tests/runtime-layout.mjs "/absolute/path/resources"
```

第一条只在临时副本离线安装、编译并装配。缺缓存时按报错先在开发环境补齐，保留旧目录。第二条在另一个临时位置复制后移动，隔离全局 Node，读取三个执行器目录并核对两种单跑和组合预览。检查中的安装信息是离线样本，不连接 PinK，不提交构建。不要用真实用户数据目录作为目标。

只有按本节单独生成的 `resources` 才可作为独立目录移动。桌面联调需另备 `app/build-info.json` 中 `electronVersion` 对应的 Electron，使用独立数据目录和绝对路径，指向同一份 app、plugins 和 runtime 中的 Node。

## 检查运行目录并预览

从当前运行根目录执行。Windows PowerShell 将 `./runtime/node` 换成 `.\runtime\node.exe`。先检查配套来源，失败时恢复完整目录，不从旧仓库补个别文件。目录检查不能替代桌面实测。

```sh
./runtime/node app/scripts/verify-runtime.mjs
./runtime/node app/scripts/suite.mjs --runtime-root . --data "/absolute/path/qa-data" --suite "/absolute/path/pink-suite.json" --executable "/absolute/path/PinK.app" --project "/absolute/path/project-copy" --port 9222
```

第二条默认只预览。Windows 使用 PinK.exe 和本机绝对路径。同名节点用例将示例中的集合路径换成上述独立材料中的集合路径。其他样本按同版仓库的 `docs/pink-suite-acceptance.md` 另备。可加 `--step-environments 本机文件`，按步骤编号提供完整环境，见仓库 `qa-workbench/examples/README.md`。要执行时再加 `--run`，逐步核对预期和提交次数，确认无误后输入 `RUN`。

- `app/build-info.json` 记录构建号、输入和依赖摘要。全目录检查要求三套插件齐全，安装态集合命令只核对选中插件及其依赖。单独运行 Web 可缺 Creator。编辑器需要同级 pink-build，装配时固定共享读取器和连接器摘要。缺文件、版本不符、改动同版文件时恢复原配套目录后重新预览。
- 集合命令在标准错误显示实际根目录、Node 及装载来源，计划 JSON 走标准输出。用配套 Node 运行 `app/scripts/suite.mjs --data "/absolute/path/qa-data" --list` 或将 `--list` 换成 `--view 运行号`，只读已有记录，无须装载插件。
- 开发中新增编辑器运行文件时，同步维护 `plugins/pink-editor/package.json` 的 files。读取器在 `plugins/pink-editor/shared/`，旧示例导出仍可用。独立构建 CLI 的分发步骤见同版仓库 `plugins/pink-build/README.md`。
- 变更安装前先核对原请求并等现场结算，退出旧宿主。安装与数据分开保存。换目录、同目录更新或回退后重启并重新核对版本及预览。桌面已有的执行器和 Node 设置优先，须检查实际加载路径。查旧任务沿用原数据目录，未决不重发。运行目录只应来自可信来源，文件摘要用于发现差异，不代替签名。
