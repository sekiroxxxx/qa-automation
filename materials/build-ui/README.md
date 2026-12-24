# 构建测试材料

新增字段用例请从 [PinK 构建说明](../../plugins/pink-build/README.md) 的公开 CLI 开始。需要私有材料时，在 `TaskRequest.target.materialsPath` 指定本机材料清单的绝对路径。用例只保存引用，例如 `field.packages.android.keystorePassword` 的 `parameters.value` 可填写 `{"$material":"androidSigning.password"}`，对应清单里的 `bindings.androidSigning.password`。

**不要把本目录的两个示例直接传给公开 CLI 或根脚本的 `-Request`。** [materials.example.json](materials.example.json) 是材料清单模板，[run.example.json](run.example.json) 是原生四组用例的启动配置。根目录的 `run-build-ui.ps1` 和 `run-config-ui.ps1` 都接收公共请求，省略 `-Preview` 就进入执行流程，是否提交构建取决于请求中的 `target.mode`。

## 准备私有清单

在 `materials/build-ui/` 下新建 Git 已忽略的 `local/`，将 `materials.example.json` 复制为 `local/materials.json`。按所选用例填写，删除未使用的占位绑定。占位口令也是非空字符串，离线检查无法判断它是否正确。

- `bindings` 下的 `path` 相对清单所在目录解析，也可用绝对路径。按需把已有的 `android.keystore`、`agconnect-services.json` 放入 `local/`，在清单里填写匹配的别名与两项口令。密钥库、服务文件和口令都不要提交。
- 四组用例中，Android、OHOS、HarmonyOS NEXT、Windows 发布加密使用的 `nativeEncryption.key` 与签名密钥库分开填写。API 等级以测试机实际候选为准。`mixedPlatforms` 是混合组的适用平台清单，空数组表示本次不适用任何平台。

## 维护原生四组用例时离线核对

此流程使用源码仓库的[四组目录](../../plugins/pink-build/builtin-cases/public-combinations.json)。先按插件说明构建公共契约和插件，再把 `run.example.json` 复制为 **`materials/build-ui/local/run.json`**。填写本机的 `pink` 和 `project`，工程需有有效的 `package.json` 和测试场景。配置内的路径以 `run.json` 所在目录为基准。示例选择五个平台的发布用例，只核对 Web 桌面时将 `caseIds` 改为 `["review.publish.web-desktop"]`。

从仓库根目录依次执行。两条命令都不启动或连接 PinK。预览的输出文件必须尚不存在，重新预览时两处计划文件名一起更换。

```sh
node plugins/pink-build/dist/executor/configuration-steps-cli.js --run-config materials/build-ui/local/run.json --preview --output materials/build-ui/local/plan.json
node plugins/pink-build/dist/executor/configuration-steps-cli.js --run-config materials/build-ui/local/run.json --check-plan --expected-plan materials/build-ui/local/plan.json
```

查看计划中的 `steps.preflight` 和 `steps.execution.willSubmit`。缺材料的用例会保留原因，**其他就绪用例仍可能计划提交构建**。`ready` 仅表示离线就绪，核验返回 `matched` 仅表示计划一致，两者都不能证明签名、账号、SDK 或产物有效。

材料清单和引用文件的摘要参与计划核验。用例、材料、工程、程序或执行范围变化后重新预览。公开 CLI 接收原始公共请求，不接收这里生成的计划。原生 `--run` 会进入真实执行流程，请勿用它代替 `--check-plan`。
