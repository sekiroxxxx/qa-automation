import { useState } from "react";
import { collectionMembers, type Suite } from "@qa/automation-contracts";
import type { SavedCollection } from "../../../domain/automation/collections";
import {
  stableRevisions,
  type StableCase,
} from "../../../domain/automation/stableCases";
import { Dialog, PathInput } from "../../components/Dialog";
import { StudioIcon } from "../automation/StudioIcon";
import {
  applyStable,
  binding,
  nameForStep,
  portable,
  problem,
  stableSnapshot,
  valueText,
  type Step,
  type Business,
  type Environment,
} from "./model";

export type Library = {
  saved: SavedCollection[];
  save: (rows: SavedCollection[]) => Promise<boolean>;
};
export function EnvironmentDialog({
  value,
  save,
  close,
}: {
  value: Environment;
  save: (env: Environment) => void;
  close: () => void;
}) {
  const [env, set] = useState(value);
  const [error, fail] = useState("");
  const [picking, setPicking] = useState(false);
  async function choose() {
    setPicking(true);
    try {
      const file = await window.qa.pickPath("editor");
      if (file)
        set((old) =>
          old.executable === env.executable
            ? { ...old, executable: file }
            : old,
        );
    } catch (e) {
      fail(problem(e));
    } finally {
      setPicking(false);
    }
  }
  function commit() {
    try {
      binding(env);
      save(env);
      close();
    } catch (e) {
      fail(
        "请输入程序和工程的本机绝对路径，端口范围 1024–65535。" + problem(e),
      );
    }
  }
  return (
    <Dialog
      title="本机环境"
      onClose={close}
      footer={
        <>
          <button onClick={close}>取消</button>
          <button className="primary" disabled={picking} onClick={commit}>
            保存环境
          </button>
        </>
      }
    >
      <p className="ps-help">
        PinK
        测试共用此环境。路径只保存在本机，不随集合导出。修改后需要重新预览。
      </p>
      <div className="field">
        <label htmlFor="pink-executable">PinK 程序</label>
        <div className="path-input">
          <input
            id="pink-executable"
            placeholder="选择 PinK.app 或 PinK.exe"
            value={env.executable}
            onChange={(e) => set({ ...env, executable: e.target.value })}
          />
          <button onClick={choose} disabled={picking}>
            {picking ? "选择中…" : "选择程序"}
          </button>
        </div>
      </div>
      <PathInput
        label="测试工程"
        value={env.projectPath}
        onChange={(projectPath) => set((v) => ({ ...v, projectPath }))}
      />
      <div className="ps-pair">
        <label className="field">
          调试端口
          <input
            type="number"
            min="1024"
            max="65535"
            value={env.port}
            onChange={(e) => set({ ...env, port: e.target.value })}
          />
        </label>
        <label className="field">
          预期 PinK 版本（可选）
          <input
            value={env.version}
            placeholder="不限制版本"
            onChange={(e) => set({ ...env, version: e.target.value })}
          />
        </label>
      </div>
      <PathInput
        label="构建材料清单（可选）"
        kind="file"
        value={env.materialsPath}
        onChange={(materialsPath) => set((v) => ({ ...v, materialsPath }))}
      />
      {error && <p role="alert">{error}</p>}
    </Dialog>
  );
}

export function SavedSuites({
  suites,
  open,
  close,
}: {
  suites: Suite[];
  open: (s: Suite) => void;
  close: () => void;
}) {
  return (
    <Dialog title="已保存的集合" onClose={close}>
      {!suites.length && <p>还没有保存集合。可先临时编排，也可从文件导入。</p>}
      {suites.map((s) => (
        <button
          className="ps-open"
          key={s.id + "." + s.revision}
          onClick={() => open(s)}
        >
          <span>
            <strong>{s.title}</strong>
            <small>
              修订 {s.revision}　·　{s.steps.map(nameForStep).join(" → ")}
            </small>
          </span>
          <StudioIcon name="next" />
        </button>
      ))}
    </Dialog>
  );
}

export function StableDialog({
  library,
  step,
  business: b,
  apply,
  close,
}: {
  library: Library;
  step: Step;
  business: Business;
  apply: (s: Step) => void;
  close: () => void;
}) {
  const all = stableRevisions(library.saved, undefined, step.collection);
  const latest = all.find((s) => s.stable.familyId === step.source?.familyId);
  const [title, setTitle] = useState(step.collection.title);
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const [candidate, setCandidate] = useState<Step>();
  function pick(entry: StableCase) {
    try {
      setCandidate(applyStable(step, b, entry));
      fail("");
    } catch (e) {
      fail(problem(e));
    }
  }
  async function save(previous?: StableCase) {
    setBusy(true);
    fail("");
    try {
      const entry = stableSnapshot(step, b, title, previous);
      if (!(await library.save([...library.saved, entry])))
        throw Error("未保存稳定用例，请检查个人数据。");
      apply({
        ...step,
        source: {
          familyId: entry.stable.familyId,
          revision: entry.stable.revision,
        },
      });
    } catch (e) {
      fail(problem(e));
    } finally {
      setBusy(false);
    }
  }
  const summary = (s: Step) => (
    <div className="ps-note">
      <b>{s.collection.title}</b>
      <p>材料要求 · {s.materialIds?.join("、") || "未额外指定"}</p>
      <p>
        {s.options &&
          [
            s.options.mode === "build" ? "真实构建" : "配置检查",
            String(s.options.platforms),
          ].join(" · ")}
      </p>
      {(
        s.collection.groups ?? [
          { title: "用例", groupId: "flat", members: s.collection.cases },
        ]
      ).map((g) => (
        <p key={g.groupId}>
          {g.title} ·{" "}
          {g.members
            .map((m) => m.caseId + " " + valueText(m.parameters))
            .join("、")}
        </p>
      ))}
    </div>
  );
  return (
    <Dialog
      title="稳定用例库"
      wide
      onClose={() => {
        if (!busy) close();
      }}
    >
      {error && <p role="alert">{error}</p>}
      {candidate ? (
        <>
          <p>
            核对后仅替换当前步骤的用例、材料要求和配置。其他集合和已确认计划不变。
          </p>
          <div className="ps-pair">
            <div>当前步骤{summary(step)}</div>
            <div>
              选中修订 {candidate.source?.revision}
              {summary(candidate)}
            </div>
          </div>
          <div className="ps-row">
            <button onClick={() => setCandidate(undefined)}>返回选择</button>
            <button className="primary" onClick={() => apply(candidate)}>
              应用到当前步骤
            </button>
          </div>
        </>
      ) : (
        <fieldset disabled={busy}>
          <p className="ps-help">
            固定当前配置与用例修订，不包含本机路径、续接和步骤依赖。已有引用需单独选择更新。
          </p>
          <label className="field">
            用例名称
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <div className="ps-line">
            <button disabled={!title.trim()} onClick={() => void save()}>
              另存为稳定用例
            </button>
            {latest && (
              <button
                disabled={!title.trim()}
                onClick={() => void save(latest)}
              >
                保存为修订 {latest.stable.revision + 1}
              </button>
            )}
            {busy && <span role="status">保存中…</span>}
          </div>
          <h3 className="ps-subtitle">当前业务的修订</h3>
          {!all.length && <p>暂无保存的修订。</p>}
          {all.map((s) => (
            <button
              key={s.collection.id}
              className="ps-open"
              onClick={() => pick(s)}
            >
              <span>
                <strong>{s.collection.title}</strong>
                <small>
                  修订 {s.stable.revision}　·　
                  {collectionMembers(s.collection).length} 项
                  {s.stable.familyId === step.source?.familyId &&
                  s.stable.revision === step.source.revision
                    ? "　·　当前来源"
                    : ""}
                </small>
              </span>
              <span>对照并选用 ›</span>
            </button>
          ))}
        </fieldset>
      )}
    </Dialog>
  );
}

export function SaveDialog({
  suite,
  saved,
  save,
  close,
}: {
  suite: Suite;
  saved: Suite[];
  save: (s: Suite) => Promise<void>;
  close: () => void;
}) {
  const [title, set] = useState(suite.title);
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const latest = saved
    .filter((s) => s.id === suite.id)
    .reduce((n, s) => Math.max(n, s.revision), 0);
  const revision = Math.max(latest + 1, suite.revision);
  async function confirm() {
    setBusy(true);
    try {
      await save(portable({ ...suite, title: title.trim(), revision }));
    } catch (e) {
      fail(problem(e));
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="保存集合"
      onClose={() => {
        if (!busy) close();
      }}
      footer={
        <button
          className="primary"
          disabled={busy || !title.trim()}
          onClick={() => void confirm()}
        >
          {busy ? "保存中…" : "保存修订 " + revision}
        </button>
      }
    >
      <label className="field">
        集合名称
        <input value={title} onChange={(e) => set(e.target.value)} />
      </label>
      <p>
        保存 {suite.steps.length}{" "}
        个步骤及固定修订，保留以往版本。仅在本机保存，跨机器使用请导出集合文件。
      </p>
      {error && <p role="alert">{error}</p>}
    </Dialog>
  );
}
