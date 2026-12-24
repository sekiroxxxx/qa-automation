import type { FieldValue } from "./common.js";

export interface Platform {
  id: string;
  label: string;
  category: "X-Device" | "X-Application";
  compression: "none" | "merge_all_json" | "subpackage";
  releaseCompression?: "none" | "merge_dep" | "merge_all_json";
  debugMd5?: boolean;
  webgl2: "on" | "off";
  textureAndAtlas: boolean;
  sceneBundle: boolean;
}

export const platforms: readonly Platform[] = [
  {
    id: "web-desktop",
    label: "Web 桌面端",
    category: "X-Device",
    compression: "merge_all_json",
    webgl2: "on",
    textureAndAtlas: true,
    sceneBundle: false,
  },
  {
    id: "web-mobile",
    label: "Web 手机端",
    category: "X-Device",
    compression: "merge_all_json",
    webgl2: "on",
    textureAndAtlas: false,
    sceneBundle: false,
  },
  {
    id: "oppo-mini-game",
    label: "OPPO",
    category: "X-Application",
    compression: "subpackage",
    webgl2: "on",
    textureAndAtlas: true,
    sceneBundle: true,
  },
  {
    id: "vivo-mini-game",
    label: "vivo",
    category: "X-Application",
    compression: "subpackage",
    webgl2: "on",
    textureAndAtlas: true,
    sceneBundle: true,
  },
  {
    id: "honor-mini-game",
    label: "荣耀",
    category: "X-Application",
    compression: "subpackage",
    webgl2: "on",
    textureAndAtlas: true,
    sceneBundle: true,
  },
  {
    id: "huawei-quick-game",
    label: "华为快游戏",
    category: "X-Application",
    compression: "subpackage",
    webgl2: "on",
    textureAndAtlas: true,
    sceneBundle: true,
  },
  {
    id: "taobao-mini-game",
    label: "淘宝",
    category: "X-Application",
    compression: "subpackage",
    webgl2: "off",
    textureAndAtlas: true,
    sceneBundle: true,
  },
  {
    id: "fb-instant-games",
    label: "Facebook 即时游戏",
    category: "X-Application",
    compression: "merge_all_json",
    webgl2: "on",
    textureAndAtlas: true,
    sceneBundle: false,
  },
];

/** Base D/A coverage only. Priority B/C special baselines remain unchanged. */
export const additionalPlatforms: readonly Platform[] = [
  {
    id: "wechatgame",
    label: "微信小游戏",
    category: "X-Application",
    compression: "merge_all_json",
    debugMd5: true,
    webgl2: "on",
    textureAndAtlas: true,
    sceneBundle: true,
  },
  {
    id: "bytedance-mini-game",
    label: "抖音小游戏",
    category: "X-Application",
    compression: "merge_all_json",
    debugMd5: true,
    webgl2: "off",
    textureAndAtlas: true,
    sceneBundle: true,
  },
  {
    id: "alipay-mini-game",
    label: "支付宝",
    category: "X-Application",
    compression: "merge_all_json",
    releaseCompression: "merge_dep",
    debugMd5: true,
    webgl2: "off",
    textureAndAtlas: true,
    sceneBundle: true,
  },
  ...[
    { id: "android", label: "安卓", category: "X-Device" as const },
    { id: "google-play", label: "Google Play 商店", category: "X-Application" as const },
    { id: "windows", label: "Windows", category: "X-Device" as const },
    { id: "harmonyos-next", label: "鸿蒙 NEXT", category: "X-Device" as const },
    { id: "huawei-agc", label: "AppGallery Connect", category: "X-Device" as const },
    { id: "ohos", label: "鸿蒙", category: "X-Device" as const },
  ].map((platform): Platform => ({
    ...platform,
    compression: "none",
    releaseCompression: "none",
    webgl2: "off",
    textureAndAtlas: true,
    sceneBundle: false,
  })),
  {
    id: "openpaas",
    label: "3000+ 平台",
    category: "X-Application",
    compression: "subpackage",
    webgl2: "on",
    textureAndAtlas: true,
    sceneBundle: false,
  },
];

export const baseCombinationPlatforms: readonly Platform[] = [...platforms, ...additionalPlatforms];

export interface SpecialFieldContract {
  key: string;
  type: "boolean" | "number" | "string";
  optionalEmpty?: boolean;
  redact?: boolean;
  fingerprint?: boolean;
  missingDefault?: false;
  uiLabel?: string;
  choiceLabel?: string;
  nativeSelect?: boolean;
  arrayChoices?: string[];
  minimum?: number;
}

export interface SpecialField extends SpecialFieldContract {
  expected: FieldValue;
}

/** The reviewed A-round baseline, not a generic form schema or a configuration writer. */
export function specialFields(platform: Platform): SpecialField[] {
  const field = (key: string, baseline: FieldValue, optionalEmpty = false): SpecialField => ({
    key: `packages.${platform.id}.${key}`,
    type: typeof baseline as SpecialField["type"],
    expected: baseline,
    ...(optionalEmpty ? { optionalEmpty: true } : {}),
  });
  if (platform.id === "web-desktop")
    return [
      field("useWebGPU", false),
      field("resolution.designWidth", 1280),
      field("resolution.designHeight", 960),
    ];
  if (platform.id === "web-mobile")
    return [field("orientation", "auto"), field("embedWebDebugger", false)];
  if (platform.id === "fb-instant-games")
    return [field("orientation", "portrait"), field("embedWebDebugger", false)];
  if (platform.id === "taobao-mini-game")
    return [
      field("orientation", "portrait"),
      field("wasmSubpackage", false),
      field("separateEngine", false),
    ];
  const packages: Record<string, string> = {
    "oppo-mini-game": "com.oppo.cocos",
    "vivo-mini-game": "com.vivo.cocos",
    "honor-mini-game": "com.honor.cocos",
    "huawei-quick-game": "com.huawei.cocos",
  };
  if (!packages[platform.id]) throw new Error(`未定义 A 轮专属基准：${platform.id}`);
  return [
    field("package", packages[platform.id]),
    field("icon", "./icon/icon.png"),
    field("versionName", "1.0.0"),
    field("versionCode", "1"),
    field("runtimeVersion", "2.0.0"),
    field("appid", "", true),
    { ...field("appkey", "[redacted:empty]", true), redact: true },
    field("deviceOrientation", "portrait"),
    field("useDebugKey", true),
    field("privatePemPath", "", true),
    field("certificatePemPath", "", true),
    ...(platform.id !== "honor-mini-game" ? [field("separateEngine", false)] : []),
    ...(platform.id === "honor-mini-game" ? [field("minPlatformVersion", 1080)] : []),
    ...(platform.id === "huawei-quick-game" ? [field("minPlatformVersion", "1103")] : []),
    ...(["honor-mini-game", "huawei-quick-game"].includes(platform.id)
      ? [field("fullScreen", true), field("logLevel", "log")]
      : []),
  ];
}

export function selectionLabel(value: string): string {
  const labels: Record<string, string> = {
    "physics-ammo": "基于 Bullet 的物理系统",
    "physics-builtin": "内置物理系统",
    none: "无压缩",
    on: "开启",
    off: "关闭",
    merge_all_json: "合并所有 JSON",
    merge_dep: "合并依赖",
    subpackage: "小游戏分包",
    wasm: "Wasm",
    asmjs: "Asmjs",
  };
  if (!labels[value]) throw new Error(`没有适配下拉值：${value}`);
  return labels[value];
}
