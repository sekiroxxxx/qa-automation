import { previewTask, startTask } from "./taskRuntime";
import { usePreviewScope } from "./useTasks";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import type {
  ParameterSchema,
  PluginDescriptor,
  SetupActionResult,
  TaskPreview,
  TaskRef,
  AutomationTask,
  TargetQueue,
} from "@qa/automation-contracts";
import { DraftNotice, useDraft } from "../../components/useDraft";
import { SchemaInput, initialParameter } from "../structured/SchemaInput";
import { CreatorQueueStudio } from "./CreatorQueueStudio";
import { message } from "./presentation";

type Values = Record<string, unknown>;
type Chain = PluginDescriptor["chains"][number];
function object(value: unknown): Values {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Values)
    : {};
}
function omitKey<T>(values: Record<string, T>, key: string) {
  return Object.fromEntries(
    Object.entries(values).filter(([name]) => name !== key),
  );
}
function withoutProperty(
  schema: ParameterSchema,
  key: string,
): ParameterSchema {
  return {
    ...schema,
    properties: omitKey(schema.properties ?? {}, key),
    required: schema.required?.filter((k) => k !== key),
  };
}
function SetupForm({
  pluginId,
  chainId,
  action,
  defaults,
  add,
  disabled,
}: {
  pluginId: string;
  chainId: string;
  action: NonNullable<Chain["setupActions"]>[number];
  defaults: Values;
  add: (v: Values) => void;
  disabled: boolean;
}) {
  const [input, setInput] = useState<Values>(() => ({
    ...object(initialParameter(action.inputSchema)),
    ...Object.fromEntries(
      Object.entries(defaults).filter(([key]) =>
        Object.hasOwn(action.inputSchema.properties ?? {}, key),
      ),
    ),
  }));
  const [result, setResult] = useState<SetupActionResult>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <details>
      <summary>{action.title}</summary>
      <fieldset disabled={disabled || busy} className="plain-fieldset">
        <SchemaInput
          label={action.title + "参数"}
          schema={action.inputSchema}
          value={input}
          change={(v) => {
            setInput(object(v));
            setResult(undefined);
            setError("");
          }}
        />
        <button
          onClick={async () => {
            setBusy(true);
            setError("");
            setResult(undefined);
            try {
              setResult(
                await window.qa.setupAction(pluginId, {
                  chainId,
                  actionId: action.id,
                  input,
                }),
              );
            } catch (e) {
              setError(message(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          {action.title}
        </button>
        {error && <p role="alert">{error}</p>}
        {result && (
          <div>
            <p role="status">{result.message}</p>
            {result.items?.map((r, i) => (
              <button key={i} onClick={() => add(r.values)}>
                加入队列 · {r.title}
              </button>
            ))}
          </div>
        )}
      </fieldset>
    </details>
  );
}

export function TargetQueuePanel({
  plugin,
  plugins,
  switchChain,
  exit,
  history,
  chain,
  queue,
  openTask,
  sceneTarget,
  onStarted,
}: {
  plugin: PluginDescriptor;
  plugins: PluginDescriptor[];
  switchChain: (p: string, c: string) => void;
  exit: () => void;
  history: () => void;
  chain: Chain;
  queue: TargetQueue;
  openTask: (ref: TaskRef) => void;
  sceneTarget?: Values;
  onStarted?: (task: AutomationTask) => void;
}) {
  const pluginId = plugin.id;
  const { itemsKey, itemIdKey } = queue;
  const arraySchema = chain.targetSchema.properties?.[itemsKey];
  const itemSchema = arraySchema?.items ?? {};
  const template = object(
    Array.isArray(chain.targetDefaults[itemsKey])
      ? chain.targetDefaults[itemsKey][0]
      : undefined,
  );
  const makeRow = (values: Values = {}) => ({
    ...object(initialParameter(itemSchema)),
    ...structuredClone(template),
    ...values,
    [itemIdKey]: crypto.randomUUID(),
  });
  const draft = useDraft(
    "target-queue:" + pluginId + ":" + chain.id,
    {
      title: chain.title,
      target: {
        ...chain.targetDefaults,
        [itemsKey]: Array.isArray(chain.targetDefaults[itemsKey])
          ? chain.targetDefaults[itemsKey].map((v) => makeRow(object(v)))
          : [],
      } as Values,
    },
    z.object({ title: z.string(), target: z.record(z.string(), z.unknown()) }),
  );
  const { title, target } = draft.draft;
  const rows: Values[] = Array.isArray(target[itemsKey])
    ? target[itemsKey].map(object)
    : [];
  const setRows = (next: Values[]) =>
    draft.setDraft((d) => ({
      ...d,
      target: { ...d.target, [itemsKey]: next },
    }));
  const [preview, setPreview] = useState<{ key: string; plan: TaskPreview }>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const key = JSON.stringify(draft.draft);
  const scope = usePreviewScope(
    pluginId,
    chain.id,
    "target-queue:" + pluginId + ":" + chain.id,
    key,
  );
  useEffect(() => {
    setError("");
    setPreview(undefined);
  }, [key]);
  const mounted = useRef(true);
  const pending = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const plan = preview?.key === key ? preview.plan : undefined;
  const sharedSchema = withoutProperty(chain.targetSchema, itemsKey);
  const rowSchema = withoutProperty(itemSchema, itemIdKey);
  async function perform(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(message(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function review() {
    void perform(async () => {
      setPreview(undefined);
      const requestId = crypto.randomUUID();
      const plan = await previewTask(
        pluginId,
        {
          requestId,
          title,
          chainId: chain.id,
          target,
          collection: {
            id: requestId,
            title,
            pluginId,
            chainId: chain.id,
            revision: chain.revision,
            cases: [],
          },
        },
        scope(),
      );
      if (mounted.current) setPreview({ key, plan });
    });
  }
  function start() {
    if (!plan?.canStart) return;
    void perform(async () => {
      setPreview(undefined);
      const task = await startTask(pluginId, plan);
      if (mounted.current) {
        if (onStarted) onStarted(task);
        else openTask({ pluginId: task.pluginId, taskId: task.id });
      }
    });
  }
  if (pluginId === "creator-build" && chain.id === "connect")
    return (
      <CreatorQueueStudio
        plugin={plugin}
        plugins={plugins}
        switchChain={switchChain}
        exit={exit}
        history={history}
        sceneTarget={sceneTarget}
        rows={rows}
        setRows={setRows}
        createRow={makeRow}
        idKey={itemIdKey}
        rowSchema={rowSchema}
        title={title}
        rename={(v) => draft.setDraft({ ...draft.draft, title: v })}
        plan={plan}
        review={review}
        start={start}
        adjust={() => setPreview(undefined)}
        busy={busy}
        error={error}
        draftNotice={
          draft.storageError || !sceneTarget ? (
            <DraftNotice {...draft} discard={() => draft.clearDraft()} />
          ) : null
        }
        actions={
          chain.setupActions?.some((a) => a.id !== "listCreators")
            ? chain.setupActions
                .filter((a) => a.id !== "listCreators")
                .map((a) => (
                  <SetupForm
                    key={a.id}
                    pluginId={pluginId}
                    chainId={chain.id}
                    action={a}
                    defaults={{
                      ...target,
                      ...template,
                      ...(sceneTarget && {
                        dashboardPath: sceneTarget.dashboardPath,
                      }),
                    }}
                    disabled={busy}
                    add={(v) => setRows([...rows, makeRow(v)])}
                  />
                ))
            : null
        }
      />
    );
  return (
    <section className="collection-editor">
      <h2>{chain.title}</h2>
      <p>{chain.description}</p>
      <DraftNotice {...draft} discard={() => draft.clearDraft()} />
      <fieldset disabled={busy} className="plain-fieldset">
        <label className="field">
          任务名称
          <input
            value={title}
            onChange={(e) =>
              draft.setDraft({ ...draft.draft, title: e.target.value })
            }
          />
        </label>
        {!!Object.keys(sharedSchema.properties ?? {}).length && (
          <SchemaInput
            label="本轮目标"
            schema={sharedSchema}
            value={omitKey(target, itemsKey)}
            change={(v) =>
              draft.setDraft({
                ...draft.draft,
                target: { ...object(v), [itemsKey]: rows },
              })
            }
          />
        )}
        {chain.setupActions?.map((action) => (
          <SetupForm
            key={action.id}
            pluginId={pluginId}
            chainId={chain.id}
            action={action}
            defaults={{ ...target, ...template }}
            disabled={busy}
            add={(v) => setRows([...rows, makeRow(v)])}
          />
        ))}
        <h3>{arraySchema?.title || "目标队列"}</h3>
        {rows.map((row, index) => (
          <fieldset className="parameter-object" key={String(row[itemIdKey])}>
            <legend>第 {index + 1} 项</legend>
            <SchemaInput
              schema={rowSchema}
              label="目标配置"
              value={omitKey(row, itemIdKey)}
              change={(v) =>
                setRows(
                  rows.map((r, i) =>
                    i === index
                      ? { ...object(v), [itemIdKey]: row[itemIdKey] }
                      : r,
                  ),
                )
              }
            />
            <div className="toolbar">
              <button
                disabled={!index}
                onClick={() => {
                  const next = [...rows];
                  [next[index - 1], next[index]] = [
                    next[index],
                    next[index - 1],
                  ];
                  setRows(next);
                }}
              >
                上移
              </button>
              <button
                onClick={() => setRows(rows.filter((_, i) => i !== index))}
              >
                移除此项
              </button>
            </div>
          </fieldset>
        ))}
        <div className="toolbar">
          <button onClick={() => setRows([...rows, makeRow()])}>
            添加队列项
          </button>
          <button
            disabled={!title.trim() || !rows.length}
            onClick={() => review()}
          >
            预览接入队列
          </button>
        </div>
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        {plan && (
          <section>
            <h3>队列预览</h3>
            <p>{plan.reason}</p>
            <p>
              所选 {plan.selectedCount} 项 · 计划提交{" "}
              {plan.plannedSubmissions ?? "待确认"}
            </p>
            {plan.items.map((i) => (
              <p key={i.id}>
                {i.title} ·{" "}
                {
                  {
                    ready: "就绪",
                    blocked: "受阻",
                    pending: "待确认",
                    "not-applicable": "不适用",
                  }[i.status]
                }{" "}
                {i.reason}
              </p>
            ))}
            <button
              className="primary"
              disabled={!plan.canStart}
              onClick={() => start()}
            >
              开始接入
            </button>
          </section>
        )}
      </fieldset>
    </section>
  );
}
