import {
  createContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import type { EnvironmentSettings } from "../../shared/settings";
import type { PluginCatalog } from "../../shared/bridge";
import { taskStarts } from "../features/automation/taskRuntime";
import { Dialog } from "./Dialog";

export const OpenEnvironment = createContext<(() => void) | undefined>(
  undefined,
);

export function ExecutionEnvironment({
  onClose,
  watching,
}: {
  onClose: () => void;
  watching: boolean;
}) {
  const [settings, setSettings] = useState<EnvironmentSettings>();
  const [catalog, setCatalog] = useState<PluginCatalog>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const waiting = useSyncExternalStore(
    taskStarts.subscribe,
    taskStarts.snapshot,
  ).some((item) => !item.rejected && !item.task);
  useEffect(() => {
    let live = true;
    Promise.all([window.qa.getSettings(), window.qa.plugins()]).then(
      ([current, loaded]) => {
        if (live) {
          setSettings(current);
          setCatalog(loaded);
        }
      },
      (e) => {
        if (live) setError(String(e));
      },
    );
    return () => {
      live = false;
    };
  }, []);

  const target = settings?.bundledEnvironment;
  const saved = settings?.restartRequired;
  const same =
    target &&
    settings?.pluginsDirectory === target.pluginsDirectory &&
    settings.nodePath === target.nodePath;
  const available =
    target && window.qa.useBundledEnvironment && !saved && !same;
  const blocked = watching || waiting;
  async function confirm() {
    if (
      !settings ||
      !available ||
      blocked ||
      busy ||
      !window.qa.useBundledEnvironment
    )
      return;
    setBusy(true);
    setError("");
    try {
      await window.qa.useBundledEnvironment({ confirmed: true, settings });
      setSettings({ ...settings, restartRequired: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title="执行环境"
      wide
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <button onClick={onClose} disabled={busy}>
            {available ? "取消" : "关闭"}
          </button>
          {available && (
            <button
              className="primary"
              disabled={blocked || busy}
              onClick={() => void confirm()}
            >
              {busy ? "正在核验…" : "确认使用随包环境"}
            </button>
          )}
        </>
      }
    >
      {!settings && !error && <p role="status">正在读取本机设置…</p>}
      {settings && (
        <>
          <h3>本次启动使用的设置</h3>
          <p>
            执行器目录　<code>{settings.pluginsDirectory}</code>
            <br />
            Node　<code>{settings.nodePath || "未指定，由执行器决定"}</code>
          </p>
          <p>
            本机数据　<code>{settings.dataPath}</code>
            <br />
            测试输出　<code>{settings.outputDirectory}</code>
          </p>
          {catalog?.plugins.length ? (
            <details>
              <summary>实际加载的执行器（{catalog.plugins.length}）</summary>
              {catalog.plugins.map(({ id, version }) => {
                const source = catalog.sources?.[id];
                return (
                  <p key={id}>
                    {id} · {version} ·{" "}
                    {source ? (
                      <>
                        {source.bundled ? "随包" : "外置"}{" "}
                        {source.workbenchBuild}
                        <br />
                        <code>{source.entry}</code>
                        <br />
                        代码摘要　<code>{source.codeDigest}</code>
                      </>
                    ) : (
                      "来源未记录"
                    )}
                  </p>
                );
              })}
            </details>
          ) : (
            <p>当前没有加载成功的执行器。</p>
          )}
          {target && window.qa.useBundledEnvironment ? (
            <>
              <h3>随包环境 · {target.buildId}</h3>
              <p>
                执行器目录　<code>{target.pluginsDirectory}</code>
                <br />
                Node　<code>{target.nodePath}</code>
              </p>
              <p className="notice" role="status">
                {saved
                  ? "已保存。请在任务收尾后退出并重新打开工作台，核对实际加载来源。"
                  : same
                    ? "当前已选择这两个路径。若加载失败，请恢复完整配套目录后重启工作台。"
                    : blocked
                      ? "请先核对原请求并等待任务收尾，不要重新发起。"
                      : "确认后核验配套文件，仅保存以上两条随包路径。退出并重新打开工作台后一起生效。本次会话不变，不搬迁数据或历史。"}
              </p>
            </>
          ) : (
            <p>
              此工作台未提供可核验的随包切换。请保留现有设置，或使用完整集成包。
            </p>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </Dialog>
  );
}
