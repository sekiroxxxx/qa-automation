# PinK 构建用例

**新增或复验自动化用例**请从 [PinK 构建说明](../plugins/pink-build/README.md) 开始。公开 CLI 的 `describe` 给出可选的 `field.*` 用例、平台、修订和预设。用 `TaskRequest` 做 `preview`，确认范围后再决定是否 `run`。配置检查用 `target.mode = "configuration"`，提交构建用 `"build"`。两种模式的 `run` 都可能操作真实 PinK。

根目录的 `run-build-ui.ps1`、`run-config-ui.ps1` 都把 `-Request` 交给同一个公开 CLI。仅预览时必须加 `-Preview`，脚本名不会限定模式。旧记录中的 `-Plan`、`-CatalogFile`、`-StepsFile`、`-RunConfig` 不适用于这两个脚本。

`run-history-ui.ps1` 属于 Windows 历史界面专项，会操作真实 PinK。它依赖同一工程和版本的成功、失败记录，读取旧格式的 `cases[].task`。干净检出不含这些记录，不能直接传入公共归档或当前步骤结果。另有[开发自检夹具](../plugins/pink-build/fixtures/failure-continuation/README.md)供复核旧证据。

## 查阅四组设计与历史记录

- [平台 → 用例](pink-build-cases.html#view=platform) 展示 20 个目标平台（含 iOS 和 macOS）的发布、调试、混合及「条件与扩展」。平台数只说明设计范围。
- [公共界面与历史记录](pink-build-cases.html#view=public) 列出代表平台的公共交互和复用已有任务的检查点。

用浏览器打开本地 HTML 可查看、编辑和导出四组用例，页面不会启动 PinK 或写回源文件。导出的完整用例、启动配置及 `review.*` 编号不能直接当作公共请求或字段用例使用。维护原生目录时按[材料与离线核对说明](../materials/build-ui/README.md)操作。页面的计划导入只识别旧 `pink-build-plan`，无法读取当前原生启动计划 `pink-configuration-steps-launch-plan` 或公开 CLI 的预览输出。

页面快照和早期设计文档里有旧工具链接、原测试机路径及本地报告引用。查源文件请用下方链接。`results/` 未随仓库交付，历史结论不代表当前版本通过。

### 如何读设计卡片

页面区分“明确检查 / 仅保留回读 / 待补材料或候选”。测试名称、包名、版本、合法 URL、超时等直接定义在用例里。文件、账号和真实服务按需准备。前三组包含普通开关、2D 物理、缓存宏和基准预设，仅保留的当前值不计修改覆盖。依赖项目能力、文件、账号候选或兼容环境的场景进入第四组。

L10N 未启用时语言控件不存在是正确预期。1958 包启用后，取消目标不收缩默认/回退候选，也不自动修正或禁用下拉。全部取消不等于跳过本地化。共享 L10N/资源 UI 由 Web 桌面代表验证，第四组按适用平台选择。

AGC 文件选择与构建前 JSON 解析分开；三组均主动填匹配包名。比例按 Android/Google 与 AGC 分开判定，版本/超时保留各自字符串规则，不统一要求即时拦截。源码规则已回写；缺真实材料/候选的分支单独保留，详见完整设计。

调试组采用 Bullet（physics-ammo），混合组保持 Cannon 并按工程和平台适用性执行；异常输入按当前实现，不增加业务限制。缺材料只影响对应分支。历史 52 项与本页四组设计分开记录。

[完整组合搭配与材料边界](pink-build-combination-design.md) · [公共与历史 UI 设计](pink-build-ui-automation-design.md)

<details>
<summary>维护来源和页面生成</summary>

- [schema.json](../plugins/pink-build/builtin-cases/schema.json) 和 [presentation.json](../plugins/pink-build/builtin-cases/presentation.json) 供公开插件生成字段集合与预设，字段操作能力见 [field-capabilities.ts](../plugins/pink-build/executor/field-capabilities.ts)。
- [public-combinations.json](../plugins/pink-build/builtin-cases/public-combinations.json) 提供四组模板、平台输入和条件场景，供原生目录编译和页面生成使用。修改它不会更新公开插件的预设。
- [cases.json](../plugins/pink-build/builtin-cases/cases.json) 保留旧 18 平台记录、公共专项与证据索引。[ui-bindings.json](../plugins/pink-build/builtin-cases/ui-bindings.json) 提供展示用控件信息。
- [form-validation-design.json](../plugins/pink-build/builtin-cases/form-validation-design.json) 定义第四组反向样本。默认生成页面时合入完整用例，原生目录按 `FORM-` 样本 ID 显式选择，适用性说明和受阻样本单独保留。

[生成器](../plugins/pink-build/builtin-cases/generate.mjs) 使用[页面模板](../plugins/pink-build/builtin-cases/page-shell.html)、插件编译产物和开发依赖。按插件说明构建后，从仓库根目录生成副本，先建好 `results/` 并选未占用的文件名。

```sh
node plugins/pink-build/builtin-cases/generate.mjs --output results/pink-build-cases.html
```

省略 `--output` 会覆盖仓库中的 `docs/pink-build-cases.html`。生成页面不执行用例。

</details>

<details>
<summary>2026-10-22 表单反向校验记录（1958 包，路径相对仓库根目录）</summary>

2026-10-22 第四组“表单反向校验”已按源码规则细化：仍为 29 条检查点，不同错误输入按独立样本展开，分别看前提、触发、提示/修正、按钮、任务和恢复。公共字段由 Web 桌面代表，平台差异单列。结构化样本已随完整用例导出，可按页面给出的 ID 显式加载；缺材料或未适配项单独保留。web-desktop 公共样本在 1958 包已有 30 项通过、2 项 L10N 受阻的汇总记录（`results/2026-10-22-public-eight-recheck-1792656676890/acceptance-summary-report.html`），原 22 项复用，本批仅补验 8 项非 L10N；协议根应显示必填的预期已按源码修正并单项补验，本批原配置已恢复，Zip 按强制远程防护、CCONB 按关闭仍可编辑阈值的当前实现判定；未提交构建或修改引擎，后续 Windows、微信、抖音、淘宝 8 项专属反向样本已实机通过（`results/2026-10-22-platform-eight-1792659733452/execution/2026-10-22T09-05-46-391Z/report.html`），三平台签名及AGC文件/包名另有18项通过（`results/2026-10-22-native-form-1792660577977/acceptance-summary-report.html`），恢复失败停止后项也已有本批实际故障记录，其余专属样本仍未验收；[完整规则与风险](pink-build-combination-design.md#第四组产品表单反向校验2026-10-22)、[最小后续产物范围](pink-build-ui-automation-design.md#关键配置最终效果最小后续范围仅设计)均在现有文档维护。

2026-10-22 随后仅验收 OPPO、vivo、荣耀、华为快游戏的 `FORM-Q01`，**36 项全部通过，每平台 9 项**：包名、版本名、版本号、运行时版本清空各 1 项，版本号 `0`、`-1`、`1.5`、`abc` 各 1 项，版本名 `qa-version` 1 项。仅为被测字段声明临时合法非空初态，复用现有 UI 适配，每组最多 2 项。空值显示通用必填提示，vivo 包名显示自定义非空提示；非空特殊版本文本不提示错误，主构建按钮始终可用。这是已批准的当前实现基线，不证明平台版本合法性或提交后的防护。没有提交构建、修改 SDK 或引擎，之前通过项未重跑，PEM 缺材料与 L10N 保留。本批报告（`results/2026-10-22-quick-form-1792663578813/execution/2026-10-22T10-07-01-480Z/report.html`）；配置恢复与文件核对（`results/2026-10-22-quick-form-1792663578813/after.json`）。末次核对任务及引擎文件未变，所有原有配置值已恢复。vivo 打开时自动避让的输出名已通过 UI 恢复；产品新增 OPPO、华为快游戏默认偏好，以及 vivo/荣耀原来缺省的语言键和荣耀空 AppID，故偏好文件整体不字节相同。没有执行 L10N 分支。

</details>
