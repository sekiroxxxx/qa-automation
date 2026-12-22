import { createPortal } from "react-dom";
import { useState } from "react";
import type { PluginDescriptor } from "@qa/automation-contracts";
import { Dialog } from "../../components/Dialog";
import { newTestChains } from "./buildStudioModel";
import { StudioIcon } from "./StudioIcon";

export function ChainPicker({
  plugins,
  pluginId,
  chainId,
  choose,
  compact = false,
}: {
  compact?: boolean;
  plugins: PluginDescriptor[];
  pluginId?: string;
  chainId?: string;
  choose: (pluginId: string, chainId: string) => void;
}) {
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState("");
  const selected = plugins.find((p) => p.id === pluginId);
  const chain = selected?.chains.find((c) => c.id === chainId);
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const groups = plugins
    .map((p) => ({
      plugin: p,
      chains: newTestChains(p).filter((c) => {
        const description = [p.name, p.id, c.title, c.id, c.description]
          .join(" ")
          .toLowerCase();
        return terms.every((term) => description.includes(term));
      }),
    }))
    .filter((g) => g.chains.length);
  return (
    <>
      <button
        className="chain-picker"
        aria-label="切换业务链路"
        aria-haspopup="dialog"
        onClick={() => {
          setQuery("");
          setOpen(true);
        }}
      >
        <StudioIcon name="library" />
        {compact ? (
          "切换业务链路"
        ) : (
          <span>
            <small>{selected?.name || "执行器"}</small>
            <strong>{chain?.title || "选择业务链路"}</strong>
          </span>
        )}
        <span aria-hidden="true">⌄</span>
      </button>
      {open &&
        createPortal(
          <Dialog title="切换业务链路" onClose={() => setOpen(false)}>
            <div
              className="chain-picker-body"
              onKeyDown={(e) => {
                const buttons = Array.from(
                  e.currentTarget.querySelectorAll<HTMLButtonElement>(
                    "button[data-chain]",
                  ),
                );
                const index = buttons.indexOf(
                  document.activeElement as HTMLButtonElement,
                );
                if (!buttons.length) return;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const next =
                    index < 0
                      ? e.key === "ArrowDown"
                        ? 0
                        : buttons.length - 1
                      : (index +
                          (e.key === "ArrowDown" ? 1 : -1) +
                          buttons.length) %
                        buttons.length;
                  buttons[next].focus();
                }
                if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
                  e.preventDefault();
                  buttons[0].click();
                }
              }}
            >
              <input
                type="search"
                autoFocus
                placeholder="搜索执行器或业务链路"
                aria-label="搜索执行器或业务链路"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="chain-picker-results">
                {groups.map(({ plugin, chains }) => (
                  <section key={plugin.id}>
                    <h3>{plugin.name}</h3>
                    {chains.map((c) => (
                      <button
                        key={c.id}
                        data-chain={plugin.id + ":" + c.id}
                        aria-pressed={
                          plugin.id === pluginId && c.id === chainId
                        }
                        onClick={() => {
                          setOpen(false);
                          choose(plugin.id, c.id);
                        }}
                      >
                        {c.title}
                        {plugin.id === pluginId && c.id === chainId && (
                          <span aria-hidden="true">✓</span>
                        )}
                      </button>
                    ))}
                  </section>
                ))}
                {!groups.length && (
                  <p>
                    {terms.length
                      ? "没有匹配的业务链路。"
                      : "当前没有可用的执行器链路。"}
                  </p>
                )}
              </div>
            </div>
          </Dialog>,
          document.body,
        )}
    </>
  );
}
