import { useContext, useState } from "react";
import { OpenEnvironment } from "../../components/ExecutionEnvironment";
import type { PluginSource } from "../../../shared/automationHost";
import { hasHostAccess } from "../../browserBridge";
import type { SavedCollection } from "../../../domain/automation/collections";
import type {
  PluginDescriptor,
  AutomationTask,
  TaskRef,
} from "@qa/automation-contracts";
import { message } from "../automation/presentation";
import { isCreatorBuild } from "../automation/buildStudioModel";

export function ExecutorRecovery({
  onRecovered,
  errors,
  saved,
  tasks,
  openTask,
}: {
  onRecovered: () => void;
  errors: string[];
  saved: SavedCollection[];
  tasks: AutomationTask[];
  openTask: (ref: TaskRef) => void;
}) {
  const [busy, setBusy] = useState(false);
  const openEnvironment = useContext(OpenEnvironment);
  const [error, setError] = useState("");
  const [path, setPath] = useState("");
  const library = saved.filter(
    (s) =>
      s.stable && isCreatorBuild(s.collection.pluginId, s.collection.chainId),
  );
  // Reading plugins() only returns the current host catalog. Re-applying a
  // trusted directory goes through the host's pending-operation checks and load().
  async function reload(chooseDirectory: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const current = await window.qa.getSettings();
      const pluginsDirectory = chooseDirectory
        ? await window.qa.pickPath("directory")
        : current.pluginsDirectory;
      if (!pluginsDirectory) return;

      if (
        !window.confirm(
          "仅加载可信的执行器。确认保存此目录并重新加载本机执行器？\n" +
            pluginsDirectory,
        )
      )
        return;
      await window.qa.saveSettings({
        pluginsDirectory,
        nodePath: current.nodePath,
        outputDirectory: current.outputDirectory,
      });
      onRecovered();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="empty-state">
      <h1>无法加载 Creator 测试执行器</h1>
      <p>
        {hasHostAccess
          ? "补齐文件后可重新加载。若旧 Node 失效，请查看执行环境，核对能否切回随包环境。"
          : "请使用桌面版或连接本机服务。"}
      </p>
      {errors.length > 0 && <p role="alert">{errors[0]}</p>}
      <div className="toolbar">
        {hasHostAccess ? (
          <>
            <button
              className="primary"
              disabled={busy}
              onClick={() => void reload(false)}
            >
              重新加载当前目录
            </button>
            <button disabled={busy} onClick={() => void reload(true)}>
              选择执行器目录
            </button>
            {openEnvironment && (
              <button disabled={busy} onClick={openEnvironment} aria-haspopup="dialog">
                查看执行环境
              </button>
            )}
          </>
        ) : (
          <button className="primary" onClick={() => window.location.reload()}>
            刷新页面
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <details
        onToggle={(e) => {
          if (e.currentTarget.open && hasHostAccess)
            void window.qa.getSettings().then(
              (v) => setPath(v.pluginsDirectory),
              (e) => setError(message(e)),
            );
        }}
      >
        <summary>技术详情</summary>
        {path && <p>{path}</p>}
        {errors.slice(1).map((e) => (
          <p key={e}>{e}</p>
        ))}
      </details>
      {!!library.length && (
        <details>
          <summary>已保存的稳定用例</summary>
          {library.map((s) => (
            <details key={s.collection.id}>
              <summary>
                {s.collection.title} · 修订 {s.stable?.revision}
              </summary>
              {s.collection.groups?.map((g) => (
                <p key={g.groupId}>{g.title}</p>
              ))}
            </details>
          ))}
        </details>
      )}
      {tasks.map((t) => (
        <button
          className="run-row"
          key={t.id}
          onClick={() => openTask({ pluginId: t.pluginId, taskId: t.id })}
        >
          {t.title} · {t.phase.label}
        </button>
      ))}
    </section>
  );
}

export function ExecutorInfo({ plugin }: { plugin: PluginDescriptor }) {
  const [source, setSource] = useState<PluginSource>();
  const [error, setError] = useState("");
  return (
    <details
      className="executor-info"
      onToggle={(e) => {
        if (e.currentTarget.open && hasHostAccess)
          void window.qa.plugins().then(
            (catalog) => setSource(catalog.sources?.[plugin.id]),
            (e) => setError(message(e)),
          );
      }}
    >
      <summary>执行器信息</summary>
      <p>
        {plugin.name} · {plugin.version}
      </p>
      {source && (
        <>
          <p>
            {source.bundled ? "随包加载" : "外置目录"} · 协议{" "}
            {plugin.protocolVersion} · 代码摘要 {source.codeDigest.slice(0, 12)}
          </p>
          {source.workbenchBuild && <p>工作台构建 {source.workbenchBuild}</p>}
          <code>{source.entry}</code>
          <p>原目录更新后请重启工作台。</p>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
