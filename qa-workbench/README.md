# QA 工作台 2.0 架构版本

本地 Electron / React QA 工具，保留两个正式入口：

- **自己测试**：自由编排链路与检查项，空白开始、途中补项、反馈、问题、证据、复查和结束结论。
- **自动化测试**：接入独立后端，展示用例、调整和保存个人集合、预览与操作任务、查看进度和原始报告。

项目环境、个人内容、草稿、备忘录、记录和备份属于工作台。产品启动接入、执行计划、调度、判定和收尾属于执行器。人工补查独立留存，不覆盖自动化原结果。

自动化链路提供执行组合时，QA 可以把当前成员编为一组，再复制、改值、调序和保存。例如在 Web Desktop 保留两组相同宽度、不同 MD5 值的配置。预览显示执行器对每组的判定和预计提交数。运行记录按原组合关联成员检查、原生任务与证据。若终态缺少确认范围中的执行项，工作台显示“结果不完整”，仍可查看已返回的结果和原始记录。

## 构建与启动

先在 `contracts/automation` 执行 `npm ci && npm run build`，再进入本目录：

```sh
npm ci
npm run build
npm start
```

开发入口为 `npm run dev`。普通网页可用 `npm run dev:web`，保留完整个人工具，真实自动化需要桌面宿主。`npm run dev:web:live` 使用受限的本机联调桥接，仍是同一插件接口，不模拟真实执行结果。

工作台只依赖已经构建的公共合同，不需要 PinK 或 Creator 的源码。执行器包放入设置中的可信插件目录，重新打开工作台后发现。开发默认目录是仓库的 `plugins/`；打包版本默认是包内 `resources/plugins/`，也可在设置修改。

运行环境由插件维护。当前 PinK 独立包携带对应宿主的 Node 运行时；源码联调需要 Node.js 24+，也可在设置显式指定程序。未接入执行器不影响自己测试、备忘录和个人记录。

## 验证与打包

```sh
npm run build
npm test
```

`npm test` 无需启动桌面，覆盖宿主、领域逻辑、草稿、计划、备份和任务跟踪。宿主与领域测试读取编译产物，修改后先构建。

需要验证开发版桌面交互时，构建后按场景选择入口。以下脚本只启动隐藏的开发版 Electron，使用临时数据和模拟插件，不启动成品或真实 Creator。

- `npm run test:smoke` 覆盖人工记录与附件、备份恢复、通用集合、任务和人工补查。
- `npm run test:queue` 覆盖通用队列的调序、交接、继续和移除插件后的归档回看。
- `npm run test:studio` 覆盖 Creator V3 多版本和全平台构建。
- 需要上述全部场景时，`npm run test:desktop` 会先重新构建，再串行运行这三个入口。

## 体验包

在 macOS 或 Windows 的 `qa-workbench` 目录运行下列命令。组包和默认包体核查均不启动桌面。将示例路径换成对应的输出 ZIP。

```sh
npm ci
npm run package:trial
npm run test:packaged -- path/to/workbench.zip --expect-empty
```

Mac Apple 芯片还支持带 Creator 插件的配套包。

```sh
npm run package:trial -- --bundle-plugins creator-build
npm run test:packaged -- path/to/with-creator.zip --expect-creator
```

打包在独立暂存目录按锁文件重新编译公共契约和工作台，使用锁定版本的 Electron 组装应用。`release/` 中每份 ZIP 有独立构建号，包含工作台、运行依赖、使用说明和 `build-info.json`。清单记录源码基线提交、实际构建输入摘要、平台、架构及签名状态。

`test:packaged` 默认只核对包体，包括 ZIP 摘要（有同名 `.sha256` 时比对）、内外清单、入口文件、契约、插件目录与配套依赖，以及 macOS 签名。省略类型参数时按清单识别。默认结果中 `packageCheck` 只表示包体核查结果，`launch`、`pluginSource`、`business` 均为 `not-run`。

**仅在需要显示成品窗口时**，在对应核查命令末尾追加 `--launch`。包体核查通过后，从该 ZIP 的解压目录启动工作台，使用临时个人目录，核对实际程序、页面和插件来源。独立包启动一次，检查空目录和空插件列表。配套包启动三次，分别核对默认包内插件、已保存的同版本外置副本、从设置改回包内目录后重启的执行器及依赖路径。两种包均不执行模拟业务、真实 Creator 或构建任务，业务验收另行进行。

macOS 默认生成带临时签名的本机验收包。使用团队的 Developer ID 和 `notarytool` 钥匙串配置时，设置 `QA_WORKBENCH_MAC_SIGN_IDENTITY` 和 `QA_WORKBENCH_MAC_NOTARY_PROFILE`，再显式执行 `npm run package:trial -- --notarize`。Windows 输出便携包，需在 Windows 实机分别核查包体与启动行为。

## 代码边界

```text
src/renderer/app/                首页、导航与装配
src/renderer/features/manual/    人工链路、测试与复查
src/renderer/features/automation/ 通用集合、任务、结果界面
src/renderer/features/records/   记录入口
src/renderer/features/targets/   项目与环境
src/renderer/features/workspace/ 备忘录与设置
src/domain/                     人工模型、快照和个人自动化集合
src/main/plugin-host/           插件发现、路由与归档读取
src/main/desktop/               系统文件与手动启动能力
src/preload/                    有限桌面接口
```

界面使用数据描述和通用组件，不导入产品执行代码。插件发现和身份错误明确显示。未知的实际范围用“待确认”表示，后端计数和结果直接呈现；HTML 报告缺失不阻断已有分项结果。

## 保存

个人数据使用 `personal-v2.json`；浏览器使用新的独立存储空间。旧测试数据不迁移。草稿独立保留，保存失败不清除输入。个人备份包含已保存定义、人工记录、集合、备忘录及问题附件；自动化输出目录与原始报告另行保留。

新自动化归档可在插件移除后回看；正在运行但失去后端的任务显示状态待确认。个人集合保留来源定义，执行器升级导致修订不匹配时需要重新确认，不静默改写个人输入。

架构目标见 [基线](../docs/qa-workbench-executor-baseline.md)，本轮改动与验证边界见 [实施记录](../docs/qa-workbench-architecture-upgrade.md)。
