# 内部验证用工作台运行目录

从仓库根目录用对应平台的 Node.js 24.2+、npm 和已缓存的锁定依赖生成。下例的父目录须存在，目标目录须位于仓库外且尚不存在。

```sh
node qa-workbench/scripts/stage-runtime.mjs "/absolute/path/resources"
node qa-workbench/tests/runtime-layout.mjs "/absolute/path/resources"
```

第一条只在临时副本离线安装、编译并装配。缺缓存时按报错先在开发环境补齐，保留旧目录。第二条在另一个临时位置复制后移动，隔离全局 Node，读取三个执行器目录并核对两种单跑和组合预览。检查中的安装信息是离线样本，不连接 PinK，不提交构建。不要用真实用户数据目录作为目标。

## 移动与检查

把整个 resources 目录移到新位置。下面从移动后的目录执行。Windows PowerShell 将 `./runtime/node` 换成 `.\runtime\node.exe`。先检查配套来源，失败时恢复完整目录，不从旧仓库补个别文件。

```sh
./runtime/node app/scripts/verify-runtime.mjs
./runtime/node app/scripts/suite.mjs --runtime-root . --data "/absolute/path/qa-data" --suite "/absolute/path/pink-suite.json" --executable "/absolute/path/PinK.app" --project "/absolute/path/project-copy" --port 9222
```

第二条默认只预览。程序路径在 Windows 使用 PinK.exe。测试工程副本、独立预期和集合 JSON 按[验收指南](../../docs/pink-suite-acceptance.md)另备。运行根目录提供工作台应用文件、集合 CLI、配套 Node、Creator 和两个 PinK 插件。正式安装包及 Electron 外壳不在此次装配内。桌面联调需另备与 app/build-info.json 中 electronVersion 对应的 Electron，用独立工作台数据目录和绝对路径，指向同一份 app、plugins 和 runtime 中的 Node。不要把目录检查计为桌面实测。

- `app/build-info.json` 记录构建号、输入和依赖摘要。全目录检查要求三套插件齐全，安装态集合命令只核对选中插件及其依赖。单独运行 Web 可缺 Creator。编辑器需要同级 pink-build，装配时固定共享读取器和连接器摘要。缺文件、版本不符、改动同版文件时恢复原配套目录后重新预览。
- 集合命令在标准错误显示实际根目录、Node 及装载来源，计划 JSON 走标准输出。用配套 Node 运行 `app/scripts/suite.mjs --data "/absolute/path/qa-data" --list` 或将 `--list` 换成 `--view 运行号`，只读已有记录，无须装载插件。
- 开发中新增编辑器运行文件时，同步维护 `plugins/pink-editor/package.json` 的 files。读取器在 `plugins/pink-editor/shared/`，旧示例导出仍可用。独立构建 CLI 继续使用[原分发步骤](../../plugins/pink-build/README.md)。
- 变更安装前先核对原请求并等现场结算，退出旧宿主。安装与数据分开保存。换目录、同目录更新或回退后重启并重新核对版本及预览。桌面已有的执行器和 Node 设置优先，须检查实际加载路径。查旧任务沿用原数据目录，未决不重发。运行目录只应来自可信来源，文件摘要用于发现差异，不代替签名。
