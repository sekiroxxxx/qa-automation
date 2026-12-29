const sdkLabels: Record<string, string[]> = {
  设备方向: ["Orientation"],
  "引擎 asm.js 分包": ["engine asm.js subpackage"],
  屏幕方向: ["Screen orientation"],
  游戏包名: ["Game Package Name"],
  "private.pem 路径": ["private.pem path"],
  "certificate.pem 路径": ["certificate.pem path"],
  日志等级: ["Log Level"],
  分离引擎: ["Separate Engine", "Wechat Engine Plugin (Separate Engine)"],
  支持的最小平台版本号: ["Supported Minimum Platform Version Number"],
  "Intent 过滤器": ["Intent filter"],
  "globalThis 全局变量适配": ["globalThis global variable adaptation."],
  全局变量: ["Global Variable"],
  "XMLHttpRequest 超时时间": ["XMLHttpRequest timeout"],
  "Websocket 超时时间": ["Websocket timeout"],
  "uploadFile 超时时间": ["uploadFile timeout"],
  "downloadFile 超时时间": ["downloadFile timeout"],
  竖屏: ["Portrait"],
  倒竖屏: ["Upside Down"],
  左横屏: ["Landscape Left"],
  右横屏: ["Landscape Right"],
  渲染后端: ["Render BackEnd"],
  密钥库路径: ["Keystore Path"],
  密钥库密码: ["Keystore Password"],
  密钥库别名: ["Keystore Alias"],
  密钥库别名密码: ["Keystore Alias Password"],
  使用调试秘钥库: ["Use the debug keystore", "Use Debug Keystore"],
  使用调试密钥库: ["Use the debug keystore", "Use Debug Keystore"],
};
export function builderUiLabels(kind: string, label: string): string[] {
  const aliases: Record<string, string[]> =
    kind === "button"
      ? {
          查看构建记录: ["View build history"],
          编译与打包结果: ["Build & Package Results"],
          构建: ["Build", "build"],
        }
      : kind === "status"
        ? { 成功: ["Success", "success"] }
        : kind === "enum"
          ? {
              开启: ["On"],
              关闭: ["Off"],
              无压缩: ["No compression"],
              合并依赖: ["Merge dependencies"],
              "合并所有 JSON": ["Merge all JSON"],
              小游戏分包: ["Mini-game subpackage"],
              "内置 2D 物理系统": ["Builtin 2D Physics System"],
              "基于 Box2D 的 2D 物理系统": ["Box2D Based 2D Physics System"],
            }
          : kind === "field"
            ? sdkLabels
            : kind === "section"
              ? { 网络超时: ["Network Timeout"] }
              : {};
  return [label, ...(aliases[label] ?? [])];
}
