import { useState } from "react";
import { Dialog } from "../../components/Dialog";
import type { BuildDraft } from "../../../domain/automation/buildDraft";
import {
  combinationOptions,
  type CombinationContext,
  type CombinationEdit,
} from "../../../domain/automation/creatorCombinations";

export type TransferProps = {
  draft: BuildDraft;
  context: CombinationContext;
  current: string;
  apply: (
    context: CombinationContext,
    edits: CombinationEdit[],
    snapshot: BuildDraft,
  ) => void;
};

function display(value: unknown) {
  if (value === undefined) return "未指定";
  if (typeof value === "boolean") return value ? "开" : "关";
  return String(value) || "空文本";
}

export function CombinationActions({
  transfer,
  active,
  title,
}: {
  transfer: TransferProps;
  active?: string;
  title: string;
}) {
  const [dialog, setDialog] = useState<TransferProps>();
  return (
    <div className="combination-actions">
      <button type="button" onClick={() => setDialog(transfer)}>
        选用已有组合
      </button>
      {active && (
        <button
          type="button"
          onClick={() =>
            setDialog({
              ...transfer,
              context: { ...transfer.context, sourceId: active },
              current: transfer.current + " · " + title,
            })
          }
        >
          同时更新其他版本
        </button>
      )}
      {dialog && (
        <CombinationPicker
          {...dialog}
          apply={transfer.apply}
          close={() => setDialog(undefined)}
        />
      )}
    </div>
  );
}

export function CombinationPicker({
  draft,
  context,
  current,
  close,
  apply,
}: TransferProps & { close: () => void }) {
  const [edits, setEdits] = useState<CombinationEdit[]>([]);
  const [error, setError] = useState("");
  const update = !!context.sourceId;
  const choices = combinationOptions(draft, context);
  const pending = edits.some((edit) => {
    const diff = choices
      .find((s) => s.id === edit.slot)
      ?.options.find((o) => o.groupId === edit.groupId)?.diff;
    return (
      !diff ||
      typeof diff === "string" ||
      !diff.fields.some(
        (f) =>
          !f.keep &&
          !f.issue &&
          (f.before === undefined || edit.overwrite.includes(f.key)),
      )
    );
  });
  const action = update ? "更新选中组合" : "选入当前版本";
  return (
    <Dialog
      wide
      title={update ? "同时更新其他版本" : "选用已有组合"}
      onClose={close}
      footer={
        <>
          {pending && <span role="status">请勾选要覆盖的字段</span>}
          <button onClick={close}>取消</button>
          <button
            className="primary"
            disabled={!edits.length || pending}
            onClick={() => {
              try {
                apply(context, edits, draft);
                close();
              } catch (e) {
                setError(
                  e instanceof Error ? e.message : "草稿已变化，请重新选择",
                );
              }
            }}
          >
            {action}
          </button>
        </>
      }
    >
      <div className="combination-picker">
        <strong>
          {update ? "来源" : "选入"} · {current}
        </strong>
        <p className="hint">
          {update
            ? "只更新明确选择的草稿，每个版本可选一组。已有值不同的字段需勾选覆盖。版本和组合的勾选状态保持不变。"
            : "选择同平台的一组，按当前版本支持的字段新建独立组合。不会自动同步后续修改。"}{" "}
          请在执行前重新预览。
        </p>
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        {choices.map(({ id, label, reason, options, checked }) => (
          <section key={id}>
            <h3>
              {label}
              {update && !checked && " · 版本未选入执行"}
            </h3>
            {reason && <p className="hint">{reason}</p>}
            {options.map(({ groupId, title, diff, excluded }) => {
              const selected = edits.find(
                (e) => e.slot === id && e.groupId === groupId,
              );
              const unchanged =
                typeof diff !== "string" &&
                !diff.fields.some(
                  (f) =>
                    !f.keep &&
                    !f.issue &&
                    (f.before === undefined || f.conflict),
                );
              const disabled =
                typeof diff === "string" || !!diff.blocked || unchanged;
              return (
                <div className="combination-option" key={groupId}>
                  <label className="studio-check">
                    <input
                      type={update ? "checkbox" : "radio"}
                      name={update ? undefined : "source-combination"}
                      checked={!!selected}
                      disabled={disabled}
                      onChange={(e) => {
                        setError("");
                        const next = update
                          ? edits.filter((v) => v.slot !== id)
                          : [];
                        if (e.target.checked)
                          next.push({ slot: id, groupId, overwrite: [] });
                        setEdits(next);
                      }}
                    />
                    {title}
                    {update && excluded && " · 未选入执行"}
                    {unchanged && " · 无可应用的差异"}
                  </label>
                  {typeof diff === "string" ? (
                    <p className="hint">{diff}</p>
                  ) : (
                    <>
                      {diff.blocked && (
                        <p className="error-text">{diff.blocked}</p>
                      )}
                      {!diff.blocked && diff.modeChange && (
                        <p className="error-text">
                          取值方式不同，选中此组将替换原取值方式和全部字段。
                        </p>
                      )}
                      <ul>
                        {diff.fields.map((f) => (
                          <li key={f.key}>
                            <span>{f.title}</span>
                            <span>
                              {f.issue
                                ? f.issue + "，不带入"
                                : f.keep
                                  ? display(f.before) +
                                    (diff.modeChange ? " · 移除" : " · 保留")
                                  : (update ? display(f.before) + " → " : "") +
                                    display(f.value)}
                            </span>
                            {f.conflict && !f.issue && selected && (
                              <label className="studio-check">
                                <input
                                  type="checkbox"
                                  checked={selected.overwrite.includes(f.key)}
                                  onChange={(e) => {
                                    const overwrite = e.target.checked
                                      ? [...selected.overwrite, f.key]
                                      : selected.overwrite.filter(
                                          (k) => k !== f.key,
                                        );
                                    setEdits(
                                      edits.map((item) =>
                                        item === selected
                                          ? { ...item, overwrite }
                                          : item,
                                      ),
                                    );
                                    setError("");
                                  }}
                                />
                                覆盖{f.title}
                              </label>
                            )}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
              );
            })}
          </section>
        ))}
      </div>
    </Dialog>
  );
}
