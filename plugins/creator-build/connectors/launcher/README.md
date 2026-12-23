# Creator 跨平台接入器

Creator 执行器内部的 macOS/Windows 启动与会话模块。在 [Creator 插件目录](../../) 使用 Node.js 22.12+ 安装依赖。受控 Dashboard 入口已在 macOS 验证 Dashboard 2.2.2，Windows 使用同一接口接入本机 Dashboard。

## 输入与会话

- `startDashboard({ dashboardPath })` 启动受控 Dashboard。控制器提供 `listCreators()`、`addCreator(creatorPath)`、`openCreator(options)` 和 `openCreatorFromTemplate(options)`。控制器可在同一执行器中服务一整批版本。
- Dashboard 的 `disconnect()` 释放连接并保留窗口。本轮启动的 Creator 都确认关闭后，可以用 `close()` 回收本轮拥有的 Dashboard。启动或创建结果不明时，控制器会拒绝回收。
- `startCreator(options)` 直接启动所选安装和已有工程。macOS 的 `creatorPath` 可指向 `.app`、`Contents/MacOS` 主程序；Windows 可指向 `CocosCreator.exe` 或其安装目录。Windows 版本从可执行文件 VersionInfo 读取，不依赖安装目录名称。
- 两个入口都接受 `creatorPath`、`projectPath`、可选的预期 `version` 和 `timeoutMs`。联调时传入 `taskId` 与 `versionItemId`，所有 `onStatus` 快照均随版本项返回。
- 新建时传 QA 确认的完整 `projectPath`。父目录须存在，目标须为空缺路径。Dashboard 支持 `template: 'hello-world'` 和 `template: 'gi'`。GI 按具体版本查 Cocos 目录，由 Dashboard 下载、创建和登记。
- `dashboard.listProjectTemplates({ creatorPath, version })` 返回所选安装的模板状态。`dashboard.createProjectFromTemplate(options)` 创建并核对登记后返回目标 Dashboard、Creator 安装、版本、实际工程路径和模板身份。建项本身结束于返回回执。
- 工作台通过构建链的 `listProjectTemplates`、`createProject`、`getProjectCreationStatus` 三个准备动作调用接入器。插件在创建前保存请求号及预期路径，成功后保存回执。同一个请求号可核对已保存的结果。`projectPath` 表示已核验的实际工程路径，`expectedProjectPath` 表示本轮预期的地址。
- 需要首次打开新建工程时，插件按 `creationReceiptId` 读取自己的建项回执，校验目标并调用 `dashboard.openCreatedProject(options, receipt)`。该入口继续检查 Dashboard 的登记版本，并允许模板清单在目标编辑器首次启动前保留来源版本。
- 会话提供实际版本、工程、PID、Playwright 的 `browser` / `page`、`status()`、`connect()`、`disconnect()`、`close()` 和 `handoff()`。Playwright 句柄留在执行器内。

```js
import { startDashboard } from './connectors/launcher/index.mjs';

const dashboard = await startDashboard({ dashboardPath });

try {
  const installed = await dashboard.listCreators();
  // 执行器已把选择解析为安装路径和完整工程路径。
  for (const { creatorPath, version, projectPath, versionItemId, template } of confirmedVersions) {
    const target = { taskId, versionItemId, creatorPath, version, projectPath, onStatus };

    // 用例准备后可关闭本轮实例，并保留工程。
    const preparation = await dashboard.openCreatorFromTemplate({ ...target, template });
    let cases;
    try { cases = await discoverCases(preparation.page); }
    finally { await preparation.close(); }

    // QA 交回调整后的完整用例，执行器确认计划后打开原工程。
    const plan = await confirmCases(target, cases);
    const execution = await dashboard.openCreator(target);
    const directive = await runBuilderAndDecideOnCleanup(execution.page, plan);
    if (directive === 'handoff') await execution.handoff();
    else if (directive === 'close') await execution.close();
    else break; // 原生任务状态不明时保留现场并暂停派发。
  }
} finally {
  // 断开 Dashboard 控制连接，保留应用和已经交给 QA 的窗口。
  await dashboard.disconnect();
}
```

`disconnect()` 释放连接并回报进程状态，之后可通过同一会话的 `connect()` 重接并核对身份。`close()` 仅请求本轮拥有的进程退出，核验 PID、启动时间和命令，并等待退出。`handoff()` 释放自动化连接并确认窗口仍存活，交接后该会话拒绝继续接入或回收。

会话收尾的 `timeoutMs` 覆盖释放连接和其后的进程操作。连接释放超时会回报 `unknown` 并保留会话；即使连接稍后释放，也需要执行器重新下达回收或交接指令。

错误的 `outcome` 区分已知受阻和状态不明。已确认启动但尚未接入时，错误仍提供 `session`，可由执行器收尾或交接。Dashboard 创建或启动结果不明时，控制器暂停后续带副作用的请求。执行器负责等待原生任务终态、关联逐版本进度和决定是否继续派发。

受控 Dashboard 在建立控制会话前失败时，会尝试回收本轮已核验的进程。错误携带 `pid`、`processState` 和 `outcome`，以便调用方判定能否重试。

## 代码与验证

- [index.mjs](index.mjs) 组装入口，[host.mjs](host.mjs) 按平台选择宿主实现并统一收口安装路径解析与路径比较。[macos.mjs](macos.mjs) 和 [windows.mjs](windows.mjs) 识别应用、版本和资源目录，查询进程及回环监听端口，并仅回收已完成身份核验的本轮进程。
- [common.mjs](common.mjs) 提供共用的超时、错误阶段和 CDP 协议核验。[creator-session.mjs](creator-session.mjs) 核验页面、实际版本和工程，管理会话生命周期。
- [dashboard.mjs](dashboard.mjs) 使用安装识别提供的资源目录和主程序路径，负责 Dashboard 请求。[project.mjs](project.mjs) 查模板并核对工程。
- 在 Creator 插件目录下运行 `node --test connectors/launcher/test/launch.test.mjs`，验证 Dashboard 请求、跨平台路径和本机进程归属。设置 `QA_AUTOMATION_WINDOWS_CREATOR_EXE`、`QA_AUTOMATION_WINDOWS_DASHBOARD_EXE` 后，Windows 实机会额外核对安装 VersionInfo、资源目录和 CDP 所有权。旧的 `PINK_TEST_WINDOWS_CREATOR_EXE` 和 `PINK_TEST_WINDOWS_DASHBOARD_EXE` 仍可使用，同一项以新变量为准。
- 在同一目录运行 `node --experimental-test-module-mocks --test connectors/launcher/scenarios/usage.mjs`，覆盖 GI 旧版本清单、同工程重接、回收与交接、掉线、PID 变化和派发暂停。
- macOS 实机验收覆盖 3.8.7 与 2.4.12 的 GI 串行接入、3.8.7 Hello World，以及 Creator 直启。
- Windows 实机已验证直启 Creator 2.4.12、3.8.8，以及 Dashboard 2.2.2 登记、建项、自动构建打开与安全关闭流程。原生登录弹窗目前由 QA 处理。
