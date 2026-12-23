# QA 工作台 · Creator V4

[配套包使用说明](TRIAL-BUNDLED.md) · [独立包使用说明](TRIAL.md) · [复验与交接](../docs/qa-handoff.md)

## 本地开发

推荐 Node.js 24。每个工程独立安装锁定依赖。在仓库根目录执行以下命令。

```sh
npm --prefix contracts/automation ci
npm --prefix contracts/automation run build
npm --prefix plugins/creator-build ci
npm --prefix qa-workbench ci
cd qa-workbench
npm run build
```

下面命令均在 `qa-workbench/` 运行。开发版默认从仓库 `plugins/` 发现插件。可以通过 `QA_PLUGINS_DIR` 指定可信的插件父目录，通过 `QA_DATA_DIR` 指定独立工作台数据目录，避免触碰日常记录。产品自身的偏好仍需单独保护。

- `npm run dev` 启动 Electron 开发环境。`npm start` 使用最近一次完整构建。
- `npm run dev:web` 只提供网页。使用产品能力需要桌面宿主或 `npm run dev:web:live` 启动的本地联调服务。
- 应用壳在 [App.tsx](src/renderer/App.tsx)。业务导航与历史恢复见 [CreatorApp.tsx](src/renderer/features/creator/CreatorApp.tsx)，装配见 [CreatorBuildWorkspace.tsx](src/renderer/features/creator/CreatorBuildWorkspace.tsx)。通用工作台的个人编辑组件不应被 Creator 的入口导入。
- [领域逻辑](src/domain/automation/) 管理稳定修订、版本选择、草稿、预览范围和复跑。窗口切换不销毁 [任务观察](src/renderer/features/automation/taskRuntime.ts)。[宿主](src/main/plugin-host/) 负责插件、启动账本、操作权限、结果与归档核对。

## 选择验证入口

| 命令 | 验证内容 |
| --- | --- |
| `npm run check` | 渲染层和宿主类型检查 |
| `npm test` | 重新编译宿主和领域代码，再运行 Node 测试，包括组件、备份、回执、队列、自动发现和复跑，不启动桌面 |
| `npm run test:storage` | 隔离浏览器的 IndexedDB、冲突和附件恢复。需要可用的 Chromium 或指定 `CREATOR_TEST_BROWSER` |
| `npm run test:desktop` | 重新构建后运行隐藏的 Electron 开发窗口，验证恢复、导航、多版本、模拟取例和报告。仅使用模拟插件 |
| `npm run test:smoke`、`npm run test:studio` | 已完整构建时可分别选用上述桌面场景 |

公共契约变动后先在对应工程重建。工作台构建和 `npm test` 会替换 `dist-electron`，请串行执行。真实工程验证单独进行。

## 体验包

```sh
npm run package:trial
npm run test:packaged -- path/to/workbench.zip --expect-empty
```

Mac Apple 芯片还支持 Creator 配套包。

```sh
npm run package:trial -- --bundle-plugins creator-build
npm run test:packaged -- path/to/with-creator.zip --expect-creator
```

用生成的 ZIP 实际路径替换示例路径。打包在独立暂存目录安装依赖并重新构建。独立包不附执行器。配套包包含 Creator 执行器、连接器、共享存储和运行依赖。使用本地 Electron 缓存时，可将 `QA_ELECTRON_ZIP_DIR` 指向锁定版本 ZIP 所在目录，组包时核对校验值。

包体检查不启动应用。它会核对 ZIP 与同名摘要文件（如有）、完整发布版本、平台数字版本、唯一构建号、内外清单、契约和插件摘要，以及 macOS 签名。核对实际加载来源时显式追加 `--launch`。独立包应展示执行器恢复页。配套包分别验证全新配置、同版本外置目录及通过宿主保存设置后重启的加载来源。该流程不启动真实 Creator，不代表业务验收。

本地临时签名仅用于本机试验。跨机器交付需单独核对目标机首次启动。需要 macOS 签名及公证时，配置 `QA_WORKBENCH_MAC_SIGN_IDENTITY` 与 `QA_WORKBENCH_MAC_NOTARY_PROFILE` 后显式使用 `--notarize`。Windows 成品在对应平台独立验证。

## 保存与恢复

[桌面存储](src/main/store.ts) 使用 `personal-v3.json`。首次读取缺少 v3 时会检查 v2，验证后写入新文件。草稿和个人数据各自保存。旧个人集合不在 Creator 界面展示。保留原数据目录和自动化输出目录，个人备份不含整个运行目录。操作未决时不要清理账本、删除原工程或切换插件。
