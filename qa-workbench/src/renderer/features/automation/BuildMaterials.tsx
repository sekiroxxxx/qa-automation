import { Segmented } from "../../components/Controls";
import { useState } from "react";
import { setupActionResultSchema } from "@qa/automation-contracts";
import type { PreparationUse } from "../../../domain/automation/buildDraft";
import { queryAndroidTools } from "./buildReferences";
import { Dialog, PathInput } from "../../components/Dialog";
import { SchemaInput } from "../structured/SchemaInput";
import { message } from "./presentation";
import type {
  BuildChain,
  BuildTarget,
  CreatorSettings,
} from "./buildStudioModel";
import {
  effectiveAgcMaterial,
  type AutomaticBuildVersion,
  type AgcMaterial,
} from "./automaticBuildDraft";
import type { SetupActionResult } from "@qa/automation-contracts";

export function agcSummary(material: ReturnType<typeof effectiveAgcMaterial>) {
  if (!material.path) return "未指定补充文件";
  const source = material.source === "override" ? "本版指定" : "整轮默认";
  const policy = material.replace ? "允许替换无效配置" : "不允许替换";
  return [source, material.path, policy].join(" · ");
}

export function AutomaticAgcDialog({
  settings,
  row,
  save,
  close,
}: {
  settings: CreatorSettings;
  row?: AutomaticBuildVersion;
  save: (material: AgcMaterial) => void;
  close: () => void;
}) {
  const initial = row ?? settings;
  const [file, setFile] = useState(initial.agcServiceConfigPath ?? "");
  const [inherit, setInherit] = useState(!!row && !file);
  const [replace, setReplace] = useState(initial.replaceAgcServiceConfig);
  const path = file.trim();
  const material: AgcMaterial = inherit
    ? replace === undefined
      ? {}
      : { replaceAgcServiceConfig: replace }
    : path
      ? {
          agcServiceConfigPath: path,
          replaceAgcServiceConfig: replace === true,
        }
      : {};
  const effective = effectiveAgcMaterial(settings, material);
  function restoreDefault() {
    setInherit(true);
    setFile("");
    setReplace(undefined);
  }
  return (
    <Dialog
      title={row ? "此版本 AGC 材料" : "整轮 AGC 材料"}
      onClose={close}
      footer={
        <>
          <button onClick={close}>取消</button>
          <button
            className="primary"
            disabled={!!row && !inherit && !path}
            onClick={() => save(material)}
          >
            {row ? "用于此版本" : "用于整轮"}
          </button>
        </>
      }
    >
      <p className="hint">
        {row
          ? "Creator " +
            row.version +
            " · " +
            (row.projectPath || "构建时新建工程")
          : "全平台构建时，未单独指定文件的版本使用此默认文件。"}
      </p>
      {row && (
        <label className="field">
          文件来源
          <select
            value={inherit ? "default" : "override"}
            onChange={(event) => {
              if (event.target.value === "default") restoreDefault();
              else {
                setInherit(false);
                setReplace(false);
              }
            }}
          >
            <option value="default">继承整轮文件</option>
            <option value="override">为此版本另选文件</option>
          </select>
        </label>
      )}
      {inherit ? (
        <label className="field">
          替换权限
          <select
            value={replace === undefined ? "inherit" : String(replace)}
            onChange={(event) => {
              const policy = event.target.value;
              setReplace(policy === "inherit" ? undefined : policy === "true");
            }}
          >
            <option value="inherit">跟随整轮设置</option>
            <option value="false">此版本不允许替换</option>
            <option value="true" disabled={!settings.agcServiceConfigPath}>
              本轮允许此版本替换无效配置
            </option>
          </select>
        </label>
      ) : (
        <>
          <PathInput
            label="华为 AGC 服务配置文件"
            kind="file"
            value={file}
            onChange={(value) => {
              setFile(value);
              setReplace(false);
            }}
          />
          <label className="studio-check">
            <input
              type="checkbox"
              checked={!!path && replace === true}
              disabled={!path}
              onChange={(event) => setReplace(event.target.checked)}
            />
            本轮允许替换未通过校验的 AGC 配置
          </label>
        </>
      )}
      {row ? (
        <>
          <p role="status" className="agc-summary">
            生效设置 ·{" "}
            {inherit || path ? agcSummary(effective) : "请为此版本选择文件"}
          </p>
          {(!inherit || replace !== undefined) && (
            <button className="text-button" onClick={restoreDefault}>
              恢复整轮设置
            </button>
          )}
        </>
      ) : (
        file && (
          <button
            className="text-button"
            onClick={() => {
              setFile("");
              setReplace(false);
            }}
          >
            移除默认文件
          </button>
        )
      )}
      <p className="hint">
        优先使用工程中有效的 AGC 配置。补充文件使用本机 JSON
        绝对路径，缺失或不可读时由 Builder 校验。
      </p>
    </Dialog>
  );
}

// Only a lost reply to a submitted write supersedes earlier field results.
export function toolApplicationReply(
  request: Promise<SetupActionResult>,
  submitted: readonly string[],
  onError: (reason: string) => void,
): Promise<SetupActionResult> {
  return request.catch((error) => {
    onError(message(error));
    const reason = "本次应用结果未核实";
    return {
      message: reason,
      items: submitted.map((field) => ({
        title: (field === "sdkPath" ? "SDK" : "NDK") + " · " + reason,
        values: { field, status: "unknown", error: reason },
      })),
    };
  });
}

export function BuildMaterials({
  pluginId,
  chain,
  target,
  change,
  close,
  applying,
  applied,
  toolsOnly = false,
  observation,
  preparation,
  lastApplied,
}: {
  pluginId: string;
  chain: BuildChain;
  target: BuildTarget;
  change: (next: BuildTarget) => void;
  close: () => void;
  applying: () => void;
  applied: (report: SetupActionResult, submitted: string[]) => void;
  observation?: unknown;
  preparation?: PreparationUse;
  lastApplied?: SetupActionResult;
  toolsOnly?: boolean;
}) {
  const props = chain.targetSchema.properties ?? {};
  const agc = toolsOnly ? undefined : props.agcServiceConfigPath,
    manifest = props.materialsPath;
  const key = agc ? "agcServiceConfigPath" : "materialsPath";
  const [file, setFile] = useState(String(target[key] ?? ""));
  const [replace, setReplace] = useState(
    target.replaceAgcServiceConfig === true,
  );
  const [toolValues, setToolValues] = useState<BuildTarget>({});
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState<SetupActionResult>();
  const action = chain.setupActions?.find(
    (a) => a.id === "configureAndroidTools",
  );
  const [tab, setTab] = useState<"files" | "tools">(
    agc || manifest ? "files" : "tools",
  );
  const [query, setQuery] = useState<SetupActionResult>();
  const canQuery =
    !!preparation &&
    chain.setupActions?.some((a) => a.id === "queryAndroidTools");
  const observed = setupActionResultSchema.safeParse(observation).data;
  async function readTools() {
    if (!preparation || busy || !canQuery) return;
    setBusy(true);
    setError("");
    setQuery(undefined);
    try {
      setQuery(await queryAndroidTools(window.qa, preparation));
    } catch (e) {
      setError("未能核实当前工具路径。" + message(e));
    } finally {
      setBusy(false);
    }
  }
  const fileChanged =
    file !== String(target[key] ?? "") ||
    replace !== (target.replaceAgcServiceConfig === true);
  function useFile() {
    if (!fileChanged) {
      close();
      return;
    }
    const next = { ...target };
    delete next[key];
    delete next.replaceAgcServiceConfig;
    if (file.trim()) {
      next[key] = file.trim();
      if (agc && props.replaceAgcServiceConfig)
        next.replaceAgcServiceConfig = replace;
    }
    change(next);
    close();
  }
  async function configure() {
    if (!action || busy) return;
    applying();
    setBusy(true);
    setError("");
    setResult(undefined);
    setQuery(undefined);
    try {
      const fields = Object.fromEntries(
        Object.entries(toolValues).filter(
          ([, v]) => typeof v === "string" && v.trim(),
        ),
      );
      const submitted = Object.keys(fields);
      if (!submitted.length) return;
      const request = window.qa.setupAction(pluginId, {
        chainId: chain.id,
        actionId: action.id,
        input: {
          ...target,
          ...fields,
          ...(action.inputSchema.properties?.requestId && {
            requestId: crypto.randomUUID(),
          }),
        },
      });
      const response = await toolApplicationReply(request, submitted, setError);
      setResult(response);
      applied(response, submitted);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={toolsOnly ? "Android 工具路径" : agc ? "环境与工具" : "材料与工具"}
      onClose={() => {
        if (!busy) close();
      }}
      footer={
        <>
          <button disabled={busy} onClick={close}>
            {tab === "files" || fileChanged ? "取消" : "关闭"}
          </button>
          {(tab === "files" || fileChanged) && (
            <button className="primary" disabled={busy} onClick={useFile}>
              {agc ? "用于当前版本" : "用于本轮"}
            </button>
          )}
        </>
      }
    >
      <p className="hint">
        {String(target.version ?? "")} ·{" "}
        {String(target.projectPath || "尚未选择工程")}
      </p>
      <fieldset className="plain-fieldset" disabled={busy}>
        {action && (agc || manifest) && (
          <Segmented
            label="环境与工具"
            className="studio-tabbar"
            value={tab}
            onChange={setTab}
            options={[
              ["files", agc ? "华为 AGC" : "本轮材料"],
              ["tools", "Android 工具路径"],
            ]}
          />
        )}
        {tab === "files" && (agc || manifest) && (
          <section className="studio-form">
            <SchemaInput
              schema={agc ?? manifest}
              label={(agc ?? manifest).title ?? "材料文件"}
              value={file}
              change={(v) => {
                setFile(String(v ?? ""));
                setReplace(false);
              }}
            />
            <p className="hint">
              {agc
                ? "优先沿用工程中有效的 AGC 配置。执行华为 AGC 构建项时，执行器按需导入此文件并回读。"
                : "选择执行器使用的本机材料清单。各项引用的适用性与缺件原因以执行器预览为准。"}
            </p>
            {agc && props.replaceAgcServiceConfig && (
              <label className="studio-check">
                <input
                  type="checkbox"
                  checked={replace && !!file.trim()}
                  disabled={!file.trim()}
                  onChange={(e) => setReplace(e.target.checked)}
                />
                {props.replaceAgcServiceConfig.title ||
                  "允许替换未通过校验的 AGC 配置"}
              </label>
            )}
            {file && (
              <button
                className="text-button"
                onClick={() => {
                  setFile("");
                  setReplace(false);
                }}
              >
                {agc ? "移除此版本文件" : "移除本轮文件"}
              </button>
            )}
          </section>
        )}
        {tab === "tools" && action && (
          <section className="studio-form">
            <h3>{action.title}</h3>
            <p>{action.inputSchema.description}</p>
            <p className="hint">
              分别选择 SDK 和 NDK
              的根目录。只提交本次填写的路径，工具链可用性仍由 Builder 核验。
            </p>
            {canQuery ? (
              <button type="button" onClick={() => void readTools()}>
                查询当前路径
              </button>
            ) : (
              <p className="hint">
                当前路径未核实。需要支持查询的执行器和有效的取例现场。
              </p>
            )}
            {query ? (
              <ToolReadback result={query} label="本次查询" />
            ) : (
              <>
                {observed && (
                  <ToolReadback result={observed} label="上次取例时的配置" />
                )}
                {!result && lastApplied && (
                  <ToolReadback
                    result={lastApplied}
                    label="各目录最近一次应用回报"
                  />
                )}
              </>
            )}
            <strong>本次修改</strong>
            {Object.entries(action.inputSchema.properties ?? {})
              .filter(([key]) => key === "sdkPath" || key === "ndkPath")
              .map(([key, schema]) => (
                <SchemaInput
                  key={key}
                  label={schema.title || key}
                  schema={schema}
                  value={toolValues[key]}
                  change={(v) => {
                    setToolValues({ ...toolValues, [key]: v });
                    setResult(undefined);
                    setError("");
                  }}
                />
              ))}
            <button
              disabled={
                !Object.values(toolValues).some(
                  (v) => typeof v === "string" && v.trim(),
                )
              }
              onClick={() => void configure()}
            >
              {busy ? "正在应用…" : "应用到 Creator 并回读"}
            </button>
            {error && (
              <p role="alert" className="error-text">
                {error}
              </p>
            )}
            {result && (
              <div role="status">
                <strong>{result.message}</strong>
                {result.items?.map((r, i) => (
                  <div
                    key={i}
                    className={r.values.error ? "operation-problem" : ""}
                  >
                    <p>{r.title}</p>
                    {typeof r.values.error === "string" &&
                      !r.title.includes(r.values.error) && (
                        <small>{r.values.error}</small>
                      )}
                    {typeof r.values.path === "string" && !!r.values.error && (
                      <small>实际回读 · {r.values.path || "未取得路径"}</small>
                    )}
                  </div>
                ))}
                <small>重新获取用例可读取更新后的候选值。</small>
              </div>
            )}
          </section>
        )}
      </fieldset>
    </Dialog>
  );
}

export function ToolReadback({
  result,
  label,
}: {
  result: SetupActionResult;
  label: string;
}) {
  return (
    <div role="status">
      <strong>{label}</strong>
      {(["sdkPath", "ndkPath"] as const).map((field) => {
        const entries = result.items?.filter((i) => i.values.field === field);
        const row = entries?.length === 1 ? entries[0].values : undefined;
        const status = row?.status;
        const saved =
          (status === "read" || status === "saved") &&
          typeof row?.path === "string" &&
          row.path
            ? row.path
            : status === "unset"
              ? "未设置"
              : status === "pending"
                ? "写入待确认"
                : status === "failed"
                  ? typeof row?.path === "string" && row.path
                    ? "应用失败，实际回读 " + row.path
                    : "应用失败"
                  : status === "skipped"
                    ? "未执行"
                    : "未核实";
        const runtime =
          row?.runtimeStatus === "matched"
            ? "运行路径一致"
            : row?.runtimeStatus === "different" &&
                typeof row.runtimePath === "string"
              ? "运行路径不同 · " + row.runtimePath
              : row?.runtimeStatus === "unset"
                ? "运行路径未设置"
                : "运行路径未核实";
        return (
          <p key={field} className="fullpath">
            {field === "sdkPath" ? "SDK" : "NDK"} · {saved}
            <br />
            <small>
              {runtime}
              {typeof row?.error === "string" && " · " + row.error}
            </small>
          </p>
        );
      })}
      {!result.items?.length && <p>{result.message}</p>}
    </div>
  );
}
