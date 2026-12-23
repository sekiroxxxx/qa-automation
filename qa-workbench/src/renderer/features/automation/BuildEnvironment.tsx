import { Segmented } from "../../components/Controls";
import { useId, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import type { PluginDescriptor } from "@qa/automation-contracts";
import { Dialog } from "../../components/Dialog";
import type { BuildTarget } from "./buildStudioModel";
import { message } from "./presentation";
import { normalizePathKey } from "../../../shared/platformPaths.js";

const pathPlatform = (value: string) =>
  value.includes("\\") || /^[A-Za-z]:/.test(value.trim()) ? "win32" : "posix";
const reportKey = (value: string) => {
  const trimmed = value.trim();
  return normalizePathKey(trimmed, pathPlatform(trimmed));
};

const key = "qa.creator.launch-environment.v1";
const installSchema = z.object({
  path: z.string(),
  version: z.string(),
  title: z.string().optional(),
});
const memorySchema = z.object({
  mode: z.enum(["direct", "dashboard"]),
  direct: installSchema,
  dashboard: z.object({
    path: z.string(),
    selected: installSchema,
    items: z.array(installSchema),
  }),
});
type Install = z.infer<typeof installSchema>;
type Memory = z.infer<typeof memorySchema>;
const emptyInstall = (): Install => ({ path: "", version: "" });
export function rememberedEnvironment(): Memory | undefined {
  try {
    const result = memorySchema.safeParse(
      JSON.parse(localStorage.getItem(key) ?? "null"),
    );
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
export function environmentValues(m: Memory | undefined): BuildTarget {
  if (!m) return {};
  const item = m.mode === "direct" ? m.direct : m.dashboard.selected;
  return {
    launchMode: m.mode,
    creatorPath: item.path,
    version: item.version,
    ...(m.mode === "dashboard" && { dashboardPath: m.dashboard.path }),
  };
}
export function creatorEnvironmentLabel(target: BuildTarget) {
  if (target.launchMode === "dashboard")
    return target.version
      ? "Dashboard → Creator " + target.version
      : "Dashboard · 待选择版本";
  if (target.launchMode === "direct")
    return target.version ? "Creator 直启 · " + target.version : "Creator 直启";
  return "尚未选择启动环境";
}
export function withEnvironment(target: BuildTarget, env: BuildTarget) {
  const next = { ...target };
  for (const field of ["launchMode", "creatorPath", "version", "dashboardPath"])
    delete next[field];
  return { ...next, ...env };
}
function initial(target: BuildTarget): Memory {
  const memory = rememberedEnvironment() ?? {
    mode: "direct",
    direct: emptyInstall(),
    dashboard: { path: "", selected: emptyInstall(), items: [] },
  };
  const item = {
    path: String(target.creatorPath ?? ""),
    version: String(target.version ?? ""),
  };
  if (target.launchMode === "direct") {
    memory.mode = "direct";
    memory.direct = item;
  }
  if (target.launchMode === "dashboard") {
    memory.mode = "dashboard";
    const path = String(target.dashboardPath ?? "");
    const cached =
      reportKey(memory.dashboard.path) === reportKey(path)
        ? memory.dashboard.items
        : [];
    memory.dashboard = {
      path,
      selected: item,
      items: cached,
    };
  }
  return memory;
}
export function BuildEnvironment({
  target,
  close,
  apply,
  remember = true,
  initialMode,
  starter,
  directOnly = false,
  confirmLabel = remember ? "保存环境" : "用于此版本项",
}: {
  target: BuildTarget;
  close: () => void;
  apply: (values: BuildTarget) => void;
  remember?: boolean;
  initialMode?: Memory["mode"];
  starter?: {
    plugin: PluginDescriptor;
    add: (versions: BuildTarget[]) => void;
  };
  directOnly?: boolean;
  confirmLabel?: string;
}) {
  const [draft, setDraft] = useState(() => {
      const environment = initial(target);
      return { ...environment, mode: initialMode ?? environment.mode };
    }),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const dashboard = draft.mode === "dashboard",
    bucket = dashboard ? draft.dashboard : draft.direct;
  function changePath(path: string, version = "") {
    setError("");
    setDraft((old) =>
      old.mode === "direct"
        ? {
            ...old,
            direct: {
              path,
              version:
                path === old.direct.path && !version
                  ? old.direct.version
                  : version,
            },
          }
        : path === old.dashboard.path
          ? old
          : {
              ...old,
              dashboard: { path, items: [], selected: emptyInstall() },
            },
    );
  }
  async function choose() {
    setBusy(true);
    setError("");
    try {
      const path = await window.qa.pickPath("editor");
      if (!path) return;
      changePath(path);
      // Direct mode can prefill the display version. Saving the path does not depend on it.
      if (!dashboard && window.qa.inspectBuildApp) {
        void window.qa
          .inspectBuildApp(path)
          .then((info) => {
            const version = info.version;
            if (version)
              setDraft((old) =>
                old.direct.path === path && !old.direct.version
                  ? { ...old, direct: { path, version } }
                  : old,
              );
          })
          .catch(() => {});
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function confirm(versions?: BuildTarget[]) {
    try {
      if (remember) {
        const items = dashboardReports.get(
          reportKey(draft.dashboard.path),
        )?.items;
        const preferences = items
          ? { ...draft, dashboard: { ...draft.dashboard, items } }
          : draft;
        localStorage.setItem(key, JSON.stringify(preferences));
      }
      if (versions && starter) starter.add(versions);
      else apply(environmentValues(draft));
      close();
    } catch (e) {
      setError(message(e));
    }
  }
  const form = (
    <fieldset className="plain-fieldset studio-form" disabled={busy}>
      {!directOnly && (
        <Segmented
          label="启动方式"
          value={draft.mode}
          options={[
            ["dashboard", "通过 Dashboard"],
            ["direct", "直接启动 Creator"],
          ]}
          onChange={(mode) => {
            setDraft({ ...draft, mode });
            setError("");
          }}
        />
      )}
      <label className="field">
        {dashboard ? "Dashboard 应用" : "Creator 应用"}
        <span className="path-input">
          <input
            aria-label={dashboard ? "Dashboard 安装路径" : "Creator 安装路径"}
            value={bucket.path}
            onChange={(e) => changePath(e.target.value)}
          />
          <button onClick={() => void choose()}>选择应用…</button>
        </span>
      </label>
      {!dashboard && (
        <label className="field">
          Creator 版本
          <input
            value={draft.direct.version}
            onChange={(e) =>
              setDraft({
                ...draft,
                direct: { ...draft.direct, version: e.target.value },
              })
            }
          />
        </label>
      )}
      {!starter && (
        <small>
          {remember
            ? "保存后作为新一轮的默认启动环境。"
            : "此选择用于当前接入配置。"}
          {dashboard
            ? "保存后点「开启 Dashboard」读取可用版本。"
            : "接入时由执行器核验实际版本和工程。"}
        </small>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </fieldset>
  );
  if (starter) {
    const path = draft.dashboard.path;
    return (
      <section className="setup-panel">
        {form}
        {dashboard ? (
          path.trim() ? (
            <>
              <div className="toolbar">
                <DashboardReadButton
                  plugin={starter.plugin}
                  path={path}
                  className="primary"
                />
                <DashboardReadStatus path={path} />
              </div>
              <DashboardVersionPicker
                key={path}
                path={path}
                plugin={starter.plugin}
                inline
                mode="versionItems"
                apply={confirm}
              />
            </>
          ) : (
            <button className="primary" disabled>
              开启 Dashboard
            </button>
          )
        ) : (
          <button
            className="primary"
            disabled={
              busy || !draft.direct.path.trim() || !draft.direct.version.trim()
            }
            onClick={() => confirm()}
          >
            添加 Creator 版本
          </button>
        )}
      </section>
    );
  }
  return (
    <Dialog
      title="启动环境"
      onClose={() => {
        if (!busy) close();
      }}
      footer={
        <>
          <button disabled={busy} onClick={close}>
            取消
          </button>
          <button
            className="primary"
            disabled={
              busy ||
              !bucket.path.trim() ||
              (directOnly && !draft.direct.version.trim())
            }
            onClick={() => confirm()}
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      {form}
    </Dialog>
  );
}

// Each Dashboard installation has its own most recent read and cached installations.
type DashboardRead = {
  busy: boolean;
  items?: Install[];
  status?: string;
  error?: string;
};
const dashboardReports = new Map<string, DashboardRead>();
const reportListeners = new Set<() => void>();
function subscribeDashboardReports(listener: () => void) {
  reportListeners.add(listener);
  return () => {
    reportListeners.delete(listener);
  };
}
function useDashboardReport(path: string) {
  const key = reportKey(path);
  return useSyncExternalStore(subscribeDashboardReports, () =>
    dashboardReports.get(key),
  );
}
function reportDashboard(path: string, read: DashboardRead) {
  dashboardReports.set(reportKey(path), read);
  reportListeners.forEach((listener) => listener());
}

export function DashboardReadButton({
  plugin,
  path,
  className,
  onRead,
}: {
  plugin: PluginDescriptor;
  path: string;
  className?: string;
  onRead?: () => void;
}) {
  const read = useDashboardReport(path);
  const chain = plugin.chains.find((c) =>
    c.setupActions?.some((a) => a.id === "listCreators"),
  );
  if (!path) return null;
  if (!chain) return <small>当前执行器未提供 Dashboard 版本列表。</small>;
  const chainId = chain.id;
  async function readInstallations() {
    const previous = dashboardReports.get(reportKey(path));
    if (previous?.busy) return;
    reportDashboard(path, { ...previous, busy: true, error: undefined });
    onRead?.();
    try {
      const result = await window.qa.setupAction(plugin.id, {
        chainId,
        actionId: "listCreators",
        input: { dashboardPath: path },
      });
      const items = (result.items ?? []).flatMap(({ title, values }) =>
        typeof values.creatorPath === "string" &&
        typeof values.version === "string"
          ? [{ path: values.creatorPath, version: values.version, title }]
          : [],
      );
      reportDashboard(path, {
        busy: false,
        items,
        status: `上次读取 ${new Date().toLocaleTimeString()} · ${result.message} · ${items.length} 个安装版本`,
      });
    } catch (e) {
      reportDashboard(path, { ...previous, busy: false, error: message(e) });
    }
  }
  return (
    <button
      type="button"
      className={className}
      disabled={read?.busy}
      onClick={() => void readInstallations()}
    >
      {read?.busy
        ? "正在读取版本…"
        : read?.error
          ? "重试开启 Dashboard"
          : read?.status
            ? "重新读取版本"
            : "开启 Dashboard"}
    </button>
  );
}

function rememberedDashboardItems(path: string) {
  const dashboard = rememberedEnvironment()?.dashboard;
  return dashboard && reportKey(dashboard.path) === reportKey(path)
    ? dashboard.items
    : undefined;
}

export function DashboardReadStatus({ path }: { path: string }) {
  const read = useDashboardReport(path);
  const initialStatus = rememberedDashboardItems(path)?.length
    ? "显示上次保存的安装列表"
    : "尚未读取安装列表";
  return (
    <>
      {read?.error && (
        <p role="alert" className="error-text">
          {read.error}
        </p>
      )}
      <p role="status">
        {read?.busy
          ? "执行器正在开启 Dashboard 并读取安装列表…"
          : read?.status || (read?.error ? "开启失败" : initialStatus)}
      </p>
    </>
  );
}

function installKey(item: Install) {
  return JSON.stringify([item.path, item.version]);
}

type VersionPickerDisplay =
  { inline: true; close?: never } | { inline?: false; close: () => void };

export function DashboardVersionPicker({
  plugin,
  path,
  ...purpose
}: {
  plugin: PluginDescriptor;
  path: string;
} & (
  | {
      mode: "build" | "row";
      target: BuildTarget;
      apply: (target: BuildTarget) => void;
      inline?: false;
      close: () => void;
    }
  | ({
      mode: "queue" | "versionItems";
      apply: (targets: BuildTarget[]) => void;
    } & VersionPickerDisplay)
)) {
  const group = useId();
  const read = useDashboardReport(path);
  const items = read?.items ?? rememberedDashboardItems(path) ?? [];
  const multi = !("target" in purpose);
  const [selected, setSelected] = useState(() =>
    multi
      ? []
      : [
          installKey({
            path: String(purpose.target.creatorPath ?? ""),
            version: String(purpose.target.version ?? ""),
          }),
        ],
  );
  const byId = new Map(items.map((item) => [installKey(item), item]));
  const picked = selected.flatMap((id) => byId.get(id) ?? []);
  const title = multi
    ? purpose.mode === "versionItems"
      ? "选择本轮构建版本"
      : "添加接入版本"
    : purpose.mode === "build"
      ? "选择本轮构建版本"
      : "选择此版本项的 Creator";
  function confirm() {
    const targets = picked.map((item) => ({
      launchMode: "dashboard",
      dashboardPath: path,
      creatorPath: item.path,
      version: item.version,
    }));
    if ("target" in purpose) {
      if (targets[0]) purpose.apply(targets[0]);
    } else purpose.apply(targets);
    if (purpose.inline) setSelected([]);
    else purpose.close();
  }
  const confirmButton = (
    <button
      className="primary"
      onClick={confirm}
      disabled={!picked.length || read?.busy}
    >
      {multi
        ? (purpose.mode === "versionItems" ? "加入本轮构建" : "加入队列") +
          (picked.length ? " · " + picked.length + " 项" : "")
        : purpose.mode === "build"
          ? "用于本轮构建"
          : "用于此版本项"}
    </button>
  );
  const choices = (
    <>
      {multi && items.length > 0 && <small>按勾选顺序加入。</small>}
      {items.length ? (
        <fieldset
          className="plain-fieldset dashboard-installations"
          aria-label="已安装的 Creator"
          disabled={read?.busy}
        >
          {items.map((item) => {
            const id = installKey(item);
            return (
              <label className="dashboard-installation" key={id}>
                <input
                  type={multi ? "checkbox" : "radio"}
                  name={group}
                  checked={selected.includes(id)}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setSelected((previous) =>
                      multi
                        ? checked
                          ? [...previous, id]
                          : previous.filter((value) => value !== id)
                        : [id],
                    );
                  }}
                />
                <span>
                  <strong>{item.title || `Creator ${item.version}`}</strong>
                  {!item.title?.includes(item.path) && <code>{item.path}</code>}
                </span>
              </label>
            );
          })}
        </fieldset>
      ) : (
        !read?.busy && (
          <p>{read?.items ? "没有可选安装" : "读取安装列表后选择 Creator。"}</p>
        )
      )}
    </>
  );
  if (purpose.inline)
    return items.length || read?.items ? (
      <section className="dashboard-inline-picker" aria-label="选择接入版本">
        <h4>
          {purpose.mode === "versionItems" ? "已安装版本" : "选择接入版本"}
        </h4>
        {choices}
        {items.length > 0 && confirmButton}
      </section>
    ) : null;
  return (
    <Dialog
      title={title}
      onClose={purpose.close}
      footer={
        <>
          <button onClick={purpose.close}>取消</button>
          {confirmButton}
        </>
      }
    >
      <p className="fullpath">{path}</p>
      <div className="dashboard-picker-status">
        <DashboardReadStatus path={path} />
        <DashboardReadButton plugin={plugin} path={path} />
      </div>
      {choices}
    </Dialog>
  );
}
