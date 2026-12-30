# 参考用例 · 层级选区与属性面板同步

仓库已登记 [`editor.selection-sync@1`](../plugins/pink-editor/cases/selection-sync/index.mjs)。下文保留业务目标和复验步骤。要开发另一条正式用例，请从[登记与装载](../plugins/pink-editor/README.md)开始。

**要验证的行为**　在层级管理器中切换节点时，属性面板应跟随当前选区更新。即使最后切回第一步的节点，也要能发现中途面板仍显示上一节点的问题。

业务依据见 [QA 业务记录第 26 行](https://github.com/sekiroxxxx/qa-automation/blob/b9254b7/docs/pink-current-business-context.md#L26)。有 PinK 源码权限时可对照 `0726f6c0` 的 `docs/design/inspector/overview.md` 第 109 行。

## 开始前

按[环境指南](pink-editor-onboarding.md)准备独立工程副本。正式预览和执行见[集合验收](pink-suite-acceptance.md)。可另读[场景与单选观察](../examples/pink-editor/selection.md)。仅做代码审查时单独列出尚未执行的检查。

1. 使用[样本工程](../plugins/pink-build/fixtures/failure-continuation/project/)的独立副本。操作前从副本的 `assets/selfcheck.scene` 和同名 `.meta` 核实场景身份，独立记录两个节点的名称和本地位置 Y。保留预期来源，不能用当轮界面读数反推预期。
2. 获准实机后，人工双击副本中的 `selfcheck.scene`，展开层级，单选主相机并显示属性检查器。让场景处于活动编辑组，退出预览，确认无未保存修改、无人同时操作。通过公开入口 `plugins/pink-build/dist/connectors/index.js` 的 `openPink` 仅接入已有实例，显式指定 `attachOnly: true`。核对目标并记录初始场景与选区。重要观察和输入前按[接入器约定](../plugins/pink-build/connectors/README.md#使用和收尾)重新核验身份。

## 交付目标

- **正例**　在真实层级界面依次单击主灯光（Main Light）→ 主相机（Main Camera）→ 主灯光（Main Light）。每步先在有限时间内确认层级单选及检查器归属已切到目标节点 ID，再核对属性面板实际显示的节点名、位置 Y。原选区也可能暂时稳定，超时保留实际归属，不能算作属性断言失败。三次观察各自留证。不得直接设置内部选区、改写面板或用文件值充当界面实际值。
- **反例**　保持工程、操作和读取方式相同，只把中间一步的位置 Y 预期改成一个明确错误的值。应能定位到该步该字段，身份和现场仍可信时，最后一步仍需核对。保留原始预期和本次改动。
- **异轴对照**　原场景中两个节点各自的 Y、Z 相等，误读 Z 也可能通过。另备一个临时工程副本，实机复验前只在该副本中使至少一个目标节点的本地 Z 与 Y 在面板显示精度下也不同。保存并重新打开后，从文件重取预期和场景、元数据的初始摘要。用同一用例复核，保留文件中的 Y 预期及面板中可区分的 Y、Z 读数。勿修改仓库样本或在运行中改场景。
- **收尾**　每轮都恢复运行前的选区，核对仍为原场景、无新增未保存修改，场景和元数据未被改写。按[接入器约定](../plugins/pink-build/connectors/README.md#使用和收尾)清理连接并完成收尾。遇到身份变化、弹窗或无法确认恢复时停止输入，保留现场和原因。

## 交给下一位 QA

提供本例的复验记录、可复现的正反例命令、需替换的本机参数、证据位置及判读说明。每轮单独记录任务与实例身份、场景依据、各步预期和实际、首个差异、恢复和使用权释放结果。区分断言失败、执行受阻与收尾未确认。只报告实际验证过的平台和范围。
