# Creator 构建执行器

工作台通过 `qa-plugin.json` 加载本插件。日常入口见[试用说明](../../qa-workbench/TRIAL-BUNDLED.md)。仅使用可信的执行器和隔离工程。准备阶段会读取 Builder，可能改变工程设置或打开窗口。取例不提交构建。

## 使用 CLI

使用内部运行目录时，从 `resources` 执行 `./runtime/node plugins/creator-build/cli/index.mjs --help`（Windows 使用 `.\runtime\node.exe`），不要在已装配目录重装依赖。下文链接以源码仓库为准。

使用源码时，在本插件目录用 Node.js 22.12+ 执行 `npm ci`，无需安装工作台。下面的 shell 示例中，变量分别指向本机 Creator 应用、测试工程和对应版本。加上 `--dashboard "$DASHBOARD_APP"` 可使用 Dashboard。

```sh
node cli/index.mjs --help
node cli/index.mjs run --creator "$CREATOR_APP" --project "$TEST_PROJECT" \
  --version "$CREATOR_VERSION" --platform web-desktop --cases cases.json
```

`run` 生成新的用例文件并等待输入。编辑 `cases[].steps`，保留需要的平台。输入 `execute` 才开始构建，安全结束后交给 QA。`execute close` 请求安全关闭本次启动的窗口。`quit` 停止本轮并断开连接。单独的 `prepare` 输出准备结果并在安全时回收窗口，`execute --cases` 直接执行指定文件。运行前请查阅 `--help`。CLI 会在用例文件旁的 `.creator-runs/` 保存确认和提交证据，标准输出为 JSON。退出码 0 表示通过，2 表示部分完成或已停止，1 表示其他未通过情形。

请求安全关闭时，CLI 的 `operationStatus` 是收尾前的业务结果。即使取例通过，关闭被拒仍会返回 `status: failed` 和退出码 1。先看 `sessionError`，再按原工程、进程和 `session.closeReport` 核对。工作台在原窗口操作提示或任务收尾记录中显示拒绝原因。成功提示只确认窗口已关闭。需区分是否派发时，核对关闭操作回执或任务实际目标中对应版本的 `closeReport`。

- 切换工程后，旧临时窗口在后台独立回收。在同一工作台切回原版本，从「查看接入详情」核对原取例窗口的回收结果。若回收还未完成，可稍后重新打开详情。解除引用不能证明窗口已退出。仅在原取例记录和宿主仍可核对时显示，不改变新工程的取例结果。
- `phase` 区分身份、窗口、原生派发、退出核验和前次请求待确认。窗口检查时的 `windowControl: executor` 仅说明当时由工具接入。输入事件不能证明是谁操作，也不授予关闭权。
- `request: not-sent` 表示未派发，请检查原窗口、未保存修改或提示框。`sent` 表示退出接口已调用，`unknown` 表示没有明确的派发回执。只有 `exit: closed` 确认原进程已退出。结果未明时保留现场，按原请求核对，勿重复关闭或重发构建。未进入启动器关闭流程时可能没有该报告。

不指定平台会发现全部平台。沿用当前配置使用 `useCurrentConfiguration: true` 和空的 `steps`。取例可能将 SUD 的联动构建设置保存为关闭，执行已有用例时仍需核实实际工程设置。原操作及计划逻辑源自 builder-ui-test-extension 的 `e1691f6`，旧产物规则需结合当前实际版本复核。

## 同一工程被占用或提交待核对

工作台和独立 CLI 对同一用户的同一工程协调使用权。遇到占用，先让原操作收尾。提示「工程有待核对操作」时，记下原请求号或操作号，回到发起操作的入口。不要换用直启、Dashboard 或另一个入口重发，也不要清理使用权记录。

Windows 上，同版工作台和 CLI 使用同一用户目录时，即使目录大小写、分隔符或长路径前缀不同，同一工程仍共用使用权。核对原请求还须使用原入口的数据目录。**升级或回退前**，先在原环境、原配置下结清所有未决操作，再退出旧工作台和 CLI。旧版记录依赖当时的路径拼写，须保留用户目录和数据目录的原写法。不要混用新旧版本并行操作同一工程。仍有未决时保留原环境和凭据，请维护者按原号核对。

- **工作台发起**　有报告时在「运行记录」找原版本和组。无论有无终报，先回原工作台的对应工程，展开现场提示中的「查看现场详情」核对请求号。有「只读重新核验」时先点它。原 Creator 仍可连接时保留其窗口。若原 Creator 已退出、只留下部分报告且提交仍待核对，确认其他任务已收尾后，用原数据、输出目录和执行器重开原工作台，再查「历史待核对」。重开不能保证解除限制。
- **CLI 发起**　已写入执行凭据时，查看原终端结果的 `evidenceDirectory`，或到原用例文件旁的 `.creator-runs/<任务号>/` 查证。取例、等待输入或提前中断时可能还没有该目录。保留原命令、终端输出及可取得的请求号或操作号，请维护者核对原 CLI 的本机记录和现场。工作台与 CLI 各自保存原账，重开工作台无法代查 CLI 的记录。

**Creator CLI 没有只读恢复命令。** `execute` 会发起新执行，`run` 和 `prepare` 也可能打开或操作工程，都不能用来查询旧请求。PinK 集合的 `--recover` 不适用于 Creator。

工作台的任务目录是 `<输出目录>/creator-build/<任务号>/`。两种入口均按 `admission.json` 核对请求、目标工程和版本，在对应的 `submissions/<标识>/` 对照 `intent.json` 和 `receipt.json`。意图只说明准备提交。按回执核对原生主任务及同批联动任务是否已结束，不能只看最新一条成功记录。

若只取得进程号、工程身份不明、回执缺失或主任务与联动任务无法对应，保留原件，请维护者结合原进程、工程和 Builder 记录人工核实。进程退出不能证明未提交。确认收尾且限制解除后，才按新一轮范围重新准备。

## 按职责定位

| 变化 | 入口 |
| --- | --- |
| 接入、登录和窗口身份 | [连接器](connectors/launcher/README.md) · [窗口观察](connectors/launcher/window-observation.mjs) |
| 使用权与构建后处置 | [工程使用权](executor/project-ownership.mjs) · [使用登记](executor/session-registry.mjs) · [会话结算](executor/session.mjs) · [历史核验](executor/recovery.mjs) |
| 平台字段、包名和候选 | [字段约束](executor/core/configuration/case-credibility.js) · [Android 工具](executor/adapters/creator3/android-tools.mjs) |
| 用例、预览与发现 | [用例快照](plugin/cases.mjs) · [版本诊断](plugin/version-preview.mjs) · [自动发现](plugin/automatic-build.mjs) |
| 确认与提交 | [执行许可](executor/application/creator-application.mjs) · [原生提交意图和回执](executor/storage/submissions.mjs) |
| 归属、内容和结论 | [产物定位](executor/core/evidence/build-output-path.js) · [判据](executor/core/evidence/artifact-verification.js) · [组合证据](plugin/group-execution.mjs) |

工作台默认保留交互式窗口。工程设置可显式保留或请求安全关闭。批量临时窗口只在有处置权且安全时回收。Dashboard 独立管理。任务完成、释放引用、断开连接、关闭进程分别处理。登录、人工接手、未保存内容、未决请求或身份不明时保护原现场。

同组成员共用一次主构建，不能为相同字段指定冲突目标。压缩模式可能联动远程主包设置。AGC 优先沿用工程有效材料，替换须明确允许。Android 工具使用实际回读和工程覆盖判断影响范围，未确认的写入不能自动重发。

## 同一证据的判定

[入口对照样例](tests/cli-native-evidence.json)供 CLI 和宿主测试共同使用。主任务缺失、任务编号重复、关联任务未成功或实测状态矛盾时不能通过。新增内容规则可参照[隔离扩展演练](tests/artifact-extension.test.cjs)，它只在临时副本中添加模拟判据，未将样本字段当作真实平台支持。工作台升级前请核对[加载与兼容范围](../../qa-workbench/README.md#独立升级核对)。

## 增加平台判据

1. 从一份可复现的测试工程取得版本、平台、独立预期、对应任务和实际输出结构。先检查该规则是否只适用于特定版本。避免把具体工程的凭据写入样本。
2. 在 `verificationFor` 中声明必要性、稳定检查编号及预期。预期来自确认输入或业务规则。没有独立预期时列入未覆盖。沿用已有输出入口时只补内容读取和对照。
3. 新入口通过 `artifactEntry` 等产物定位逻辑关联原生任务。限定工程内路径，核对提交前后证据。不能选择最新目录代替回执，也不能仅凭文件存在或参数回读认定产物正确。
4. 对照 [artifact-verification.test.cjs](tests/artifact-verification.test.cjs)，至少验证正确文件、内容错误、缺失或旧文件、任务错配及规则不适用。必要结果失败或缺失时不得全通过。检查预览与归档的清单一致。
5. 在本目录运行 `node --test tests/artifact-verification.test.cjs`。完整执行器测试用 `npm test`，连接器场景用 `npm run test:launcher`。推荐 Node.js 24。归属测试使用本机回环锁，建议隔离 HOME。浏览器夹具需要显式指定 `CREATOR_TEST_BROWSER`。模拟通过后仍需在适用版本的隔离工程确认真实输出。

内容规则覆盖 Creator 3.8.4 Web Desktop 的 HTML 标题、3.8.8 Android 的 Gradle 包名和目标 SDK、3.8.4 OpenPaaS 的 Manifest 游戏 ID 及新生成的 .sp 包。其他版本按已知入口或通用输出检查说明实际覆盖，不推定所有平台结构相同。

Creator 3.8.7、3.8.8 的 Web Desktop 用例明确指定 MD5 缓存开关时，预览将「Web Desktop 入口 MD5 核验或不适用依据」列为必需项。工作台和独立 CLI 使用同一规则。两版默认模板的非调试产物均由 `index.html` 引入本任务输出根目录中的入口脚本。开时应引入 `index.<5 位小写十六进制>.js`，且文件名的五位指纹与该脚本内容的 MD5 前五位一致。关时应引入 `index.js`。网页入口和脚本都须为对应原生任务新写或改写的非空文件。原始报告保存入口引用、脚本任务号、路径及文件摘要。

入队与终态的调试读数须一致。已确认的调试构建，以及构建前后均存在同一项目替换入口 `build-templates/web-desktop/index.ejs` 或 `index.html` 的情况，在报告中显示「不适用（未核对入口脚本 MD5）」及对应依据。空目录或只自定义图标时仍检查默认入口。只有默认页面末尾实际生效的内联引用会参与核验，模板容器、文本域或注释中的文字不能提供有效引用。无法确认适用条件，或明确适用但文件缺失、沿用旧文件、归属不符或内容不合预期，均不能通过必需项。未明确选择 MD5 时在未覆盖项中说明。规则限入口脚本及其引用，资源与缓存行为和网页运行另行验证。定向样例见 [web-desktop-md5.test.cjs](tests/web-desktop-md5.test.cjs)。

工作台任务归档中，检查 `record.json`、提交意图和回执，再按目标与组查看 `builder-result.json`。只分享必要的配置读数和摘要，避免分发含敏感设置的完整工程。
