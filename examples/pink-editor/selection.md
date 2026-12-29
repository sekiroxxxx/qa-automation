# 观察 PinK 场景与节点单选

用于[独立练习](../../docs/pink-editor-exercise.md)和其他节点观察。沿用[首次接入指南](../../docs/pink-editor-onboarding.md)准备的 Node.js 24.2+、测试工程副本和已打开的 PinK，无需配对。保留原资源树示例。新用例可直接导入 [scene-selection.mjs](scene-selection.mjs)。

## 从一次观察开始

先人工打开场景，让编辑画布位于活动编辑组，关闭预览和遮挡。展开层级，清空过滤，让场景根和要操作的节点都在可见范围。单选一个有本地位置的节点，保持属性检查器的名称、位置三轴可见。仅适用于这个小场景的可见单选，未覆盖折叠、虚拟滚动和多选。

下面的片段假定调用方已通过 `openPink` 取得仅接入现有实例的 `session`，并从当前工程副本读取了 `meta`。调用方负责在所有出口完成 [session.finish](../../plugins/pink-build/connectors/README.md#使用和收尾)。

```js
import { openSceneSelection } from "./scene-selection.mjs";
const selection = await openSceneSelection(session, {
  url: "db://assets/selfcheck.scene",
  uuid: meta.uuid,
});
const before = selection.initial;
const observed = await selection.read();
```

| 入口 | 含义 |
| --- | --- |
| `initial` | 绑定时的单选快照。场景 URL、UUID、画布、运行期 ID 和代次共同限定本轮。 |
| `await read()` | 返回此刻的单选及属性读数。调用方核对是否选中了目标节点。 |
| `await pointFor(fromId, nodeId)` | 复核当前选中的是 `fromId`，按目标 ID 定位唯一可见的层级名称，返回工作台页面坐标 `{ x, y }`。 |

以上调用只读。选择和恢复都由用例显式操作。若要单击，先核对原选区，现取坐标，输入前立即 `await session.verify(true)` 并用 `session.page.mouse.click(x, y)`，随后独立读取结果。坐标不能跨步骤复用。界面变化与点击并非原子操作，遇到人工介入或目标不确定时不要重试。

快照包含 `url`、`sceneId`、`frame`、`runtimeId`、`generation`、层级 `nodeId` 和 `label`，以及 `inspector.nodeId`、`inspector.name`、`inspector.position.{x,y,z}`。控件按本地 `position` 的轴标记读取。预期请从场景文件的节点 `_id`、`_name` 和 `_lpos` 独立取得，核对场景根 `_id` 与元数据一致。不要把预期值传给面板等待逻辑。

## 判读和收尾

- 同一节点归属和面板读数连续两次一致才返回。名称、数值即使与场景不符也会返回，差异由用例报告。单次样本跨多个面板，稳定采样仍可能读到持续滞后的属性。超时可查看错误的 `sample`，不要用超时代替业务反例。
- 简单浏览器分栏和场景标签可同时显示选中。浏览器组活动或编辑器内预览覆盖画布时，不能确认可编辑场景。切回场景组后允许观察当前场景，读数不能证明非活动分栏或外部浏览器里的预览已结束，操作前请另行确认。行名称和属性输入框按各自面板内的中心点判定可见，操作人另查工作台上层遮挡。
- 同场景重开也可能复用名称和节点 ID。场景、运行期或面板归属变化时，停止输入，保留证据。不要重新绑定后继续旧任务。
- 断言失败仍须恢复。记录每次输入是否已发出和确认。仅在原场景、运行期和当前选区仍可核实时，选回初始节点并复核。输入未确认时禁止再点。调用方另查场景和元数据摘要、未保存修改及其他未决影响。没有未决影响才可 `finish(true)`，有未决影响用 `finish(false)`。保留原错误和收尾结果，不能用断言成败代替收尾判定。

## 证据范围

面板定位依据为 macOS 正式版 PinK 0.0.2.4 的界面观察。层级与检查器使用 Webview 中的可见控件和归属标记，实际读取器位于[编辑器插件](../../plugins/pink-editor/shared/scene-panels.mjs)，本目录保留原导入路径。这些标记可能随版本变化。此实现仍需在 Mac 和 Windows 上分别实机复验。

有执行许可时，在仓库根目录运行 `node --test examples/pink-editor/scene-selection.test.mjs`。离线样本检查同名节点、属性延迟、场景重开和预览分栏的判读。它不验证真实 DOM 和点击。
