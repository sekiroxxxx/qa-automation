import { useEffect, useId, useRef, useState } from "react";
import { Dialog, PathInput } from "../../components/Dialog";
import {
  projectCreationResult,
  projectTemplateOptionSchema,
  type CreatedProject,
  type ProjectCreationAttempt,
  type ProjectCreationResult,
  type ProjectInstallation,
  type ProjectTemplate,
} from "./projectCreation";
import { message } from "./presentation";
import { sameInstallation } from "../../../shared/platformPaths.js";

const pathPlatform = (value: string) =>
  value.includes("\\") || /^[A-Za-z]:/.test(value.trim()) ? "win32" : "darwin";

const templates = [
  { id: "hello-world", title: "Hello World" },
  { id: "gi", title: "GI" },
] as const;
type TemplateOption = ReturnType<typeof projectTemplateOptionSchema.parse>;
type Operation = "createProject" | "getProjectCreationStatus";

async function setup(actionId: string, input: Record<string, unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      window.qa.setupAction("creator-build", {
        chainId: "build",
        actionId,
        input,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("等待 Dashboard 回报超时。")),
          120_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function BuildProjectCreation({
  installation,
  roundId,
  targetItemId,
  originalProjectPath,
  defaultTemplate = "hello-world",
  defaultParentDirectory = "",
  recovery,
  record,
  useProject,
  waitForDraft,
  close,
}: {
  installation?: ProjectInstallation;
  roundId: string;
  targetItemId?: string;
  originalProjectPath: string;
  defaultTemplate?: ProjectTemplate;
  defaultParentDirectory?: string;
  recovery?: ProjectCreationAttempt;
  record: (attempt: ProjectCreationAttempt) => ProjectCreationAttempt;
  useProject: (
    attempt: ProjectCreationAttempt,
    result: CreatedProject,
  ) => boolean;
  waitForDraft: () => Promise<void>;
  close: () => void;
}) {
  const templateGroup = useId();
  const [attempt, setAttempt] = useState(recovery);
  const [template, setTemplate] = useState<ProjectTemplate>(defaultTemplate);
  const [parent, setParent] = useState(defaultParentDirectory);
  const [name, setName] = useState("");
  const [choices, setChoices] = useState<TemplateOption[]>([]);
  const [templateLoad, setTemplateLoad] = useState(0);
  const [loading, setLoading] = useState(!recovery);
  const [templateError, setTemplateError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<Operation>();
  const working = useRef(false);
  const templateRequest = useRef<{
    key: string;
    result: ReturnType<typeof setup>;
  }>(undefined);
  const { dashboardPath, creatorPath, version } = installation ?? {};
  const originalVersion = attempt?.input.version ?? version;
  const parentDirectory = parent.trim();
  const projectName = name.trim();
  const pathSep = pathPlatform(parentDirectory) === "win32" ? "\\" : "/";
  const expectedPath =
    parentDirectory && projectName
      ? parentDirectory.replace(/[\\/]+$/, "") + pathSep + projectName
      : "";
  const validName = /^[a-zA-Z0-9_-]+$/.test(projectName);
  const isCurrentInput =
    attempt?.input.parentDirectory === parentDirectory &&
    attempt.input.projectName === projectName &&
    attempt.input.template === template;
  const result = attempt?.result;
  const showForm = !recovery && (!result || result.status === "blocked");
  const pathError =
    result?.status === "blocked" &&
    result.reasonCode === "destination_exists" &&
    isCurrentInput
      ? result.reason
      : "";
  const chosen = choices.find((option) => option.template === template);

  useEffect(() => {
    if (recovery || !dashboardPath || !creatorPath || !version) return;
    let current = true;
    setLoading(true);
    setChoices([]);
    setTemplateError("");
    const key = JSON.stringify([
      dashboardPath,
      creatorPath,
      version,
      templateLoad,
    ]);
    if (templateRequest.current?.key !== key)
      templateRequest.current = {
        key,
        result: setup("listProjectTemplates", {
          dashboardPath,
          creatorPath,
          version,
        }),
      };
    void templateRequest.current.result
      .then((response) => {
        if (!current) return;
        const items = (response.items ?? []).flatMap(({ values }) => {
          const item = projectTemplateOptionSchema.safeParse(values);
          return item.success &&
            item.data.creatorPath !== undefined &&
            sameInstallation(
              item.data.creatorPath,
              creatorPath,
              pathPlatform(creatorPath),
            ) &&
            item.data.version === version
            ? [item.data]
            : [];
        });
        if (!items.length)
          throw new Error("没有取得当前安装和版本的模板信息。");
        setChoices(items);
      })
      .catch((error) => {
        if (current) setTemplateError(message(error));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [recovery, dashboardPath, creatorPath, version, templateLoad]);

  async function operate(action: Operation, original: ProjectCreationAttempt) {
    if (working.current) return;
    working.current = true;
    setBusy(action);
    setError("");
    try {
      if (action === "createProject") {
        await waitForDraft();
        setAttempt(record(original));
      }
      const { requestId, targetItemId } = original.input;
      let result: ProjectCreationResult;
      try {
        result = projectCreationResult(
          await setup(
            action,
            action === "createProject" ? original.input : { requestId },
          ),
          original,
          action === "getProjectCreationStatus",
        );
      } catch (error) {
        result = {
          requestId,
          targetItemId,
          status: "unknown",
          reason: message(error),
        };
      }
      const updated = record({ ...original, result });
      setAttempt(updated);
      if (
        updated.result.status === "created" &&
        useProject(updated, updated.result)
      ) {
        await waitForDraft();
        setAttempt(record({ ...updated, applied: true }));
      }
    } catch (error) {
      setError(message(error));
    } finally {
      working.current = false;
      setBusy(undefined);
    }
  }

  useEffect(() => {
    if (recovery) void operate("getProjectCreationStatus", recovery);
  }, [recovery]);

  function create() {
    if (
      !installation ||
      chosen?.status !== "available" ||
      !expectedPath ||
      !validName
    )
      return;
    const requestId = crypto.randomUUID();
    void operate("createProject", {
      roundId,
      originalProjectPath,
      expectedProjectPath: expectedPath,
      input: {
        ...installation,
        requestId,
        ...(targetItemId && { targetItemId }),
        template,
        parentDirectory,
        projectName,
      },
      result: { requestId, targetItemId, status: "creating" },
    });
  }

  return (
    <Dialog
      title={recovery ? "核对工程创建结果" : "新建工程"}
      onClose={() => {
        if (!working.current) close();
      }}
      footer={
        <>
          <button type="button" disabled={!!busy} onClick={close}>
            {result?.status === "created" ? "完成" : showForm ? "取消" : "关闭"}
          </button>
          {showForm ? (
            <button
              type="button"
              className="primary"
              disabled={
                !!busy ||
                loading ||
                chosen?.status !== "available" ||
                !validName ||
                !parentDirectory
              }
              onClick={create}
            >
              创建并用于此版本
            </button>
          ) : result?.status !== "blocked" &&
            result?.status !== "created" &&
            attempt ? (
            <button
              type="button"
              disabled={!!busy}
              onClick={() => void operate("getProjectCreationStatus", attempt)}
            >
              核对建项结果
            </button>
          ) : null}
        </>
      }
    >
      <div className="studio-form">
        <p>通过 Dashboard 为 Creator {originalVersion} 创建工程。</p>
        {showForm && (
          <>
            <fieldset className="plain-fieldset studio-form" disabled={!!busy}>
              <legend>工程模板</legend>
              {templates.map(({ id, title }) => {
                const option = choices.find((entry) => entry.template === id);
                return (
                  <div key={id}>
                    <label className="row">
                      <input
                        type="radio"
                        name={templateGroup}
                        checked={template === id}
                        disabled={loading || option?.status !== "available"}
                        onChange={() => setTemplate(id)}
                      />
                      {title}
                    </label>
                    {option?.reason && (
                      <small className="hint">{option.reason}</small>
                    )}
                  </div>
                );
              })}
              {loading && <p role="status">正在检查此版本可用的模板…</p>}
              {templateError && (
                <p role="alert" className="error-text">
                  {templateError}
                </p>
              )}
              {!loading &&
                (templateError ||
                  choices.some((option) => option.status === "unknown")) && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setTemplateLoad((value) => value + 1)}
                  >
                    重新检查模板
                  </button>
                )}
            </fieldset>
            <PathInput label="父目录" value={parent} onChange={setParent} />
            <label className="field">
              工程名称
              <input
                value={name}
                aria-invalid={!!projectName && !validName}
                onChange={(event) => setName(event.target.value)}
              />
              <small className="hint">支持字母、数字、下划线和连字符。</small>
            </label>
          </>
        )}
        {(showForm || (attempt && result?.status !== "created")) && (
          <div>
            <strong>预计创建位置</strong>
            <p className="fullpath">
              {showForm
                ? expectedPath || "请选择父目录并填写工程名称"
                : (result?.expectedProjectPath ?? attempt?.expectedProjectPath)}
            </p>
            {pathError && (
              <p role="alert" className="error-text">
                {pathError}
              </p>
            )}
          </div>
        )}
        {busy ? (
          <p role="status">
            {busy === "createProject" ? "正在创建工程…" : "正在核对建项结果…"}
          </p>
        ) : result?.status === "created" ? (
          <div role="status">
            <strong>
              {attempt?.applied && !attempt.superseded
                ? "工程已创建并用于此版本"
                : "工程已创建，结果属于原版本目标"}
            </strong>
            <p className="fullpath">{result.projectPath}</p>
          </div>
        ) : result?.status === "unknown" || result?.status === "creating" ? (
          <div role="status">
            <strong>
              {result.status === "creating" ? "正在创建工程" : "结果待核对"}
            </strong>
            <p>
              {result.status === "unknown"
                ? result.reason
                : "Dashboard 尚未确认创建完成。"}
            </p>
          </div>
        ) : result?.status === "blocked" &&
          (recovery || (isCurrentInput && !pathError)) ? (
          <p role="alert" className="error-text">
            {result.reason}
          </p>
        ) : null}
        {attempt && !showForm && result?.status !== "created" && (
          <small className="hint">请求号 {attempt.input.requestId}</small>
        )}
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
