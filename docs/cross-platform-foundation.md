# 跨平台底座契约与红线（macOS / Windows）

本文档记录 QA 工作台与 Creator 执行器在 macOS 与 Windows 之间共享的底座边界、单源维护方式、双端槽位契约与长期代码红线。`contracts/automation` 继续保持无操作系统与文件系统依赖；`plugins/creator-build` 继续保持零内部包依赖、可在本目录独立 `npm ci` 运行 CLI。

## 一、四条底座边界

| 边界 | 责任与核心原语 | 唯一真源 / 所在位置 |
| --- | --- | --- |
| **1. 路径、安装身份与文件指纹** | 规范路径键（消化盘符大小写、正反斜杠、尾斜杠、`\\?\` 扩展前缀、驱动器相对路径拒绝）、安装身份比较（`.exe` 与安装目录、`.app` 与 `Contents/MacOS`）、目录分离判断（含驱动器根目录）、`file://` URL 解析与比较、跨平台相对路径排序（先转 `/` 再按 UTF-16 码元序排序） | 唯一真源：[paths.mjs](../shared/platform/paths.mjs)；镜像副本：`plugins/creator-build/shared/platform-paths.mjs`、`qa-workbench/src/shared/platformPaths.js`（配 `.d.ts`） |
| **2. 可靠文件持久化** | 原子覆盖写、独占发布（硬链接优先，非 NTFS 卷受限错误安全回退独占写入）、目录原子提交、容错读取（Windows 短重试 + 剥离 UTF-8 BOM）、安全清理 | 执行器：[json.mjs](../plugins/creator-build/shared/json.mjs)；工作台：[files.ts](../qa-workbench/src/main/files.ts) |
| **3. 进程、窗口与互斥锁** | 按意图拆分：`inspectOwnedProcess`（`alive` / `exited` / `changed` / `unknown` 四态，严禁将查询失败折叠为退出）、`inspectControllerProcess`（独立于产品过滤核对控制器 PID）、`inspectProductProcesses`（兼容 `CocosCreator*.exe` 并单列高权限不可读实例）、取消信号传递与跨工作台互斥锁 | [host.mjs](../plugins/creator-build/connectors/launcher/host.mjs)、[windows.mjs](../plugins/creator-build/connectors/launcher/windows.mjs)、[macos.mjs](../plugins/creator-build/connectors/launcher/macos.mjs)、[dashboard-ownership.mjs](../plugins/creator-build/connectors/launcher/dashboard-ownership.mjs) |
| **4. 桌面交互与打包验证** | 主进程产物路径模块随构建输出到 `dist-electron/shared/`，打包与启动校验验证脱离仓库后的实际加载；所有 `tests/*.mjs` 与 `scripts/*.mjs` 纳入常规语法检查 | [build.mjs](../qa-workbench/scripts/build.mjs)、[packaged-launch.mjs](../qa-workbench/tests/packaged-launch.mjs)、[platform-foundation.test.mjs](../qa-workbench/tests/platform-foundation.test.mjs) |

## 二、公共源码单源维护流程

1. 只修改仓库根目录唯一真源 `shared/platform/paths.mjs`。
2. 运行同步脚本生成各包随包交付的镜像副本（副本头部带有 `GENERATED FROM` 标记，**禁止直接编辑副本**）：
   ```sh
   node scripts/sync-platform-shared.mjs
   ```
3. 校验镜像一致性（CI 及两端常规测试均应通过）：
   ```sh
   node scripts/sync-platform-shared.mjs --check
   ```
4. 工作台主进程构建（`qa-workbench/scripts/build.mjs`）会在 `tsc` 后自动将 `src/shared/platformPaths.js` 复制到 `dist-electron/shared/platformPaths.js`，打包成品脱离仓库后直接加载随包产物。

## 三、跨工作台互斥锁策略

- **Windows**：使用内核级命名管道独占监听（`\\.\pipe\qa-automation-dashboard-<hash>`，`exclusive: true`），避免固定本地 TCP 端口与 Hyper-V / WSL2 / Docker 保留端口区间冲突，且进程强杀后由内核立即释放。
- **macOS**：保持现有 `127.0.0.1` 回环端口独占监听（`30000..45999`）。
- **升级约束**：Windows 不再兼容旧版端口锁。升级前请先结算未决操作并退出旧版工作台，不要同时使用新旧版本控制同一个 Dashboard。

## 四、四条长期代码红线

1. **业务与界面层禁止裸比对路径或裸拼路径缓存键**：统一使用路径/安装身份规范化与比较原语，展示保留原始路径。
2. **状态与证据落盘禁止绕开统一存储原语**：不再散落裸 `rename` / `link` / `unlink` / `rm` 和未剥离 UTF-8 BOM 的清单读取。
3. **文件/目录节点号读取必须启用 `{ bigint: true }`**，跨平台目录摘要必须先统一为 `/` 再排序。
4. **进程查询异常必须显式传播为 `unknown`**，严禁静默吞错当成“进程已退出”。

## 五、双端验证闸门

- **Windows 侧**：`node scripts/sync-platform-shared.mjs --check`、`contracts/automation` `npm test`、`plugins/creator-build` 底座与连接器测试、`qa-workbench` `check` / `test` / `test:smoke` / `package:trial:bundled` + `test:packaged -- --launch`。
- **macOS 侧**：复核 [macos.mjs](../plugins/creator-build/connectors/launcher/macos.mjs) 进程三态、控制器 PID 存活、PID 复用、退出过渡与取消信号，执行单测、桌面冒烟、`test:packaged -- --launch` 与历史包 `test:upgrade` 回归。

关联追踪：[Issue #1](https://github.com/sekiroxxxx/qa-automation/issues/1)。
