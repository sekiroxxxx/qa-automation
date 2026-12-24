import { type BuildTarget } from "./buildStudioModel";
import { StudioIcon } from "./StudioIcon";
import { newMember } from "./ExecutionMembers";
import { BuildFieldTable, BuildValue } from "./BuildStudioPanels";
import type { StudioParts } from "./useBuildStudio";
import { pathName, metaFor } from "./buildStudioModel";
export function LegacyFields({
  creatorWorkflow,
  only,
  platform,
  active,
  setOnly,
  localUnits,
  selectUnit,
  open,
  units,
  add,
  move,
  creator,
  platformDef,
  fieldTerm,
  updateParam,
  platformDefs,
  matches,
  writeMembers,
  plugin,
  chain,
  version,
  fetchCases,
}: StudioParts["legacyFields"]) {
  return (
    <>
      {" "}
      {!creatorWorkflow &&
        only &&
        platform &&
        (!active ||
          !active.members.some((m) => Object.keys(m.parameters).length)) && (
          <p className="hint">
            此范围暂无已选字段。
            <button onClick={() => setOnly(false)}>显示全部字段</button>
          </p>
        )}
      {!creatorWorkflow && platform && (
        <>
          <div className="toolbar studio-groupbar">
            <small>执行组</small>
            {localUnits.map((u) => (
              <button
                aria-pressed={u.id === active?.id}
                key={u.id}
                onClick={() => selectUnit(u)}
              >
                {u.id === active?.id && <StudioIcon name="check" />}
                {u.title}
              </button>
            ))}
            <button
              onClick={() => open("newGroup", "组合 " + (units.length + 1))}
            >
              <StudioIcon name="plus" />
              新组
            </button>
            {active && (
              <>
                <button onClick={() => add(true)}>
                  <StudioIcon name="copy" />
                  复制组
                </button>
                <details className="more-menu">
                  <summary aria-label="执行组操作">•••</summary>
                  <div>
                    <button onClick={() => open("rename", active.title)}>
                      改名
                    </button>
                    <button
                      disabled={units[0]?.id === active.id}
                      onClick={() => move(active.id)}
                    >
                      上移此组
                    </button>
                  </div>
                </details>
              </>
            )}
          </div>
          <div className="studio-config-card">
            <div className="studio-config-head">
              <h3>配置项</h3>
              <label className="studio-check">
                <input
                  type="checkbox"
                  checked={only}
                  onChange={(e) => setOnly(e.target.checked)}
                />
                只看已选
              </label>
            </div>
            {creator && platformDef
              ? (active?.members.filter((m) => m.caseId === platformDef.id)
                  .length
                  ? active.members.filter((m) => m.caseId === platformDef.id)
                  : [undefined]
                ).map((m, i) => (
                  <section key={m?.instanceId ?? "new"}>
                    {(active?.members.length ?? 0) > 1 && (
                      <h4>
                        {platformDef.title} · 成员 {i + 1}
                      </h4>
                    )}
                    <BuildFieldTable
                      definition={platformDef}
                      member={m}
                      only={only}
                      term={fieldTerm}
                      updateParam={updateParam}
                    />
                  </section>
                ))
              : platformDefs(platform.id)
                  .filter((d) => !fieldTerm || matches(d))
                  .filter(
                    (d) =>
                      !only || active?.members.some((m) => m.caseId === d.id),
                  )
                  .map((d) => {
                    const member = active?.members.find(
                      (m) => m.caseId === d.id,
                    );
                    const props = d.parameters.properties;
                    const single =
                      props &&
                      Object.keys(props).length === 1 &&
                      d.parameters.required?.includes("value")
                        ? props.value
                        : undefined;
                    return (
                      <section
                        className="studio-pink-field studio-field-row"
                        key={d.id}
                        data-field-key={d.id}
                      >
                        <label className="studio-check">
                          <input
                            type="checkbox"
                            checked={!!member}
                            onChange={(e) =>
                              writeMembers(
                                active,
                                e.target.checked
                                  ? [
                                      ...(active?.members ?? []),
                                      newMember(d, false, true),
                                    ]
                                  : (active?.members ?? []).filter(
                                      (m) => m.caseId !== d.id,
                                    ),
                              )
                            }
                          />
                          <span className="studio-field-label">
                            {d.title}
                            <small>{d.id}</small>
                          </span>
                        </label>
                        {member ? (
                          <BuildValue
                            label={d.title + "取值"}
                            schema={single ?? d.parameters}
                            value={
                              single
                                ? member.parameters.value
                                : member.parameters
                            }
                            change={(v) =>
                              writeMembers(
                                active,
                                active!.members.map((m) =>
                                  m.instanceId === member.instanceId
                                    ? {
                                        ...m,
                                        parameters: single
                                          ? {
                                              ...m.parameters,
                                              value: v,
                                            }
                                          : (v as BuildTarget),
                                      }
                                    : m,
                                ),
                              )
                            }
                          />
                        ) : (
                          <small>未选入</small>
                        )}
                      </section>
                    );
                  })}
          </div>
          <div className="studio-source">
            <small title={platformDef ? metaFor(platformDef) : plugin.name}>
              <StudioIcon name="materials" /> 用例来源 ·{" "}
              {creator
                ? [
                    platformDef?.source?.context?.creatorVersion
                      ? "Creator " + platformDef.source.context.creatorVersion
                      : undefined,
                    pathName(platformDef?.source?.context?.projectPath),
                  ]
                    .filter(Boolean)
                    .join(" · ") || chain.title
                : plugin.name}
            </small>
            {creator && !version && (
              <button
                className="text-button"
                title="获取全部平台，可能保存工程配置；提交 0 次构建"
                onClick={fetchCases}
              >
                重新读取
              </button>
            )}
          </div>
        </>
      )}
    </>
  );
}
