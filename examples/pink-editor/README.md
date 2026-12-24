# 在 PinK 资源树中重新选择场景

这条用例验证资源树的选择变化和资源身份。先从单选的场景切到 `assets` 根行，确认选中和焦点都已转移，再单击场景行。用例按资源 URL 找行，用磁盘文件名核对显示名，用同名 `.meta` 的 UUID 核对该行绑定的资源。隐藏扩展名和显示扩展名两种设置都支持。

## 先跑离线测试

在仓库根目录使用 Node.js 24.2.0 或更高版本。测试在临时目录生成场景和元数据，替换会话及资源树，不需要安装或启动 PinK。

```sh
node --test examples/pink-editor/run.test.mjs
```

## 用已有实例复验

1. 按[插件源码准备步骤](../../plugins/pink-build/README.md#准备与运行)生成 `plugins/pink-build/dist/connectors/index.js`，回到仓库根目录。实机只用这个公开入口。
2. 让环境负责人提供已通过本机调试端口打开的隔离单文件夹工程、安装路径和端口。默认工程内已有 `assets/selfcheck.scene` 与 `assets/selfcheck.scene.meta`。也可用其他工程，传 `--asset main.scene` 指定 assets 根目录下的场景。先独立记下文件名和元数据的 `uuid`。
3. 确认无人共用、没有待保存内容或弹窗，等导入完成。在资源树清空搜索、展开 `assets`，让根行和场景同时可见。**单击场景名称一次**，等属性面板稳定。不要双击打开场景。运行期间停止手动操作。
4. 按本机替换路径和端口，执行下列一组命令。第一条使用真实预期。第二条只额外要求 UUID 为已知错误值，先确认它与元数据不同。默认端口为 9222。

macOS

```sh
node examples/pink-editor/run.mjs "/Applications/PinK.app" "/Users/qa/QA 隔离工程" --port 9222
node examples/pink-editor/run.mjs "/Applications/PinK.app" "/Users/qa/QA 隔离工程" --port 9222 --expect-uuid 00000000-0000-0000-0000-000000000000
```

Windows PowerShell

```powershell
node examples/pink-editor/run.mjs "D:\Apps\PinK\PinK.exe" "D:\QA\隔离工程" --port 9222
node examples/pink-editor/run.mjs "D:\Apps\PinK\PinK.exe" "D:\QA\隔离工程" --port 9222 --expect-uuid 00000000-0000-0000-0000-000000000000
```

## 怎么判读

每次在终端打印独立的 `results/pink-editor-<任务 ID>/result.json` 路径。查看 `instance` 中的进程、启动标识、窗口及工程，再对照 `before → root → actual → after`。选中行应为场景、根、场景、场景，四步焦点均为真。核对 `actual.label` 和 `actual.uuid`，两次均须 `restored: true` 和 `finish: "released"`，原窗口仍开着。

| 退出码 | 预期结果 |
| --- | --- |
| 0 | 正例为 `pass`，`checks` 全为真 |
| 1 | 反例为 `fail`，仅 `checks.uuid` 为假，`expected.metaUuid` 仍等于实际值 |
| 2 | 执行或收尾异常。看 `phase`、`error` 和恢复、释放错误，不能当作反例成功 |

若 `finish` 为 `unresolved`，停止下一次运行，保留现场，按[接入器收尾说明](../../plugins/pink-build/connectors/README.md#使用和收尾)核对。换人时交接安装版本、工程、端口和两份证据，下一人独立读元数据并重跑正例，核对实例相同、任务 ID 不同。

## 如何改写

- [run.mjs](run.mjs) 的 `expectedScene` 从工程取独立预期，`exercise` 定义操作、断言和恢复。改测其他属性时先确定预期来源，再给 [run.test.mjs](run.test.mjs) 增加只改预期的反例。
- [asset-tree.mjs](asset-tree.mjs) 用会话的 `page` 和 `endpoint` 将可见 iframe 与资源扩展匹配。每次操作前调用 `verify(true)`，通过 Chromium 在面板内调用行的 DOM `click()`。接口或选择器变化时先核对 `inspect`。用例验证可见行的单选、焦点、名称和 UUID，不覆盖物理鼠标命中、属性面板刷新或打开场景。
- 仅接入已有实例，结束时恢复原场景选择并释放连接。可能将窗口或资源树切到前台。脚本不改写工程、不答弹窗、不发起构建、不关闭产品。
