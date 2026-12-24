import {
  CombinationActions,
  type TransferProps,
} from "../creator/CombinationPicker";
import { IconButton, SearchField } from "../../components/Controls";
import type { ComponentProps } from "react";
import type { CaseDefinition } from "@qa/automation-contracts";
import { BuildFieldTable, BuildComparison } from "./BuildStudioPanels";

import { StudioIcon } from "./StudioIcon";
import type { BuildUnit } from "./buildStudioModel";

export function CreatorGroupEditor({
  definition,
  transfer,
  units,
  active,
  excluded,
  comparing,
  compare,
  query,
  onQuery,
  only,
  setOnly,
  follow,
  clone,
  create,
  toggle,
  rename,
  move,
  remove,
  onlyPlatform,
  updateParam,
  editCell,
}: {
  editCell: (unit: BuildUnit, key: string) => void;
  definition: CaseDefinition;
  transfer?: TransferProps;
  units: BuildUnit[];
  active?: BuildUnit;
  excluded: boolean;
  comparing: boolean;
  compare: (value: boolean) => void;
  query: string;
  onQuery: (q: string) => void;
  only: boolean;
  setOnly: (v: boolean) => void;
  follow: (value: boolean) => void;
  clone: () => void;
  create: () => void;
  toggle?: () => void;
  rename: () => void;
  move: (direction: number) => void;
  remove: () => void;
  onlyPlatform: () => void;
  updateParam: ComponentProps<typeof BuildFieldTable>["updateParam"];
}) {
  const peers = active?.members.filter((m) => m.caseId === definition.id) ?? [];
  const supportsFollow =
    !!definition.parameters.properties?.useCurrentConfiguration &&
    (active?.members.length ?? 0) <= 1;
  const following =
    supportsFollow && peers[0]?.parameters.useCurrentConfiguration === true;
  const index = units.findIndex((u) => u.id === active?.id);
  return (
    <>
      <div className="creator-group-header">
        <h2 title={active?.title}>
          {definition.title} <span>/</span> <b>{active?.title ?? "新组合"}</b>
          {active && (
            <IconButton label="改名" title="重命名组合" onClick={rename}>
              <StudioIcon name="pencil" />
            </IconButton>
          )}
        </h2>

        <div className="creator-tabs">
          <button aria-pressed={!comparing} onClick={() => compare(false)}>
            <StudioIcon name="sliders" />
            参数配置
          </button>
          <button aria-pressed={comparing} onClick={() => compare(true)}>
            <StudioIcon name="library" />
            组合对照 · {units.length}
          </button>
        </div>
        {toggle && (
          <label className="studio-check">
            <input type="checkbox" checked={!excluded} onChange={toggle} />
            选入此组合
          </label>
        )}
        <div className="toolbar">
          <button onClick={create}>
            <StudioIcon name="plus" />
            新增组合
          </button>
          {active ? (
            <IconButton title="复制组合" label="复制" onClick={clone}>
              <StudioIcon name="copy" />
            </IconButton>
          ) : null}
          {active && (
            <details className="more-menu">
              <summary aria-label="执行组操作">•••</summary>
              <div>
                <button disabled={index <= 0} onClick={() => move(-1)}>
                  上移此组
                </button>
                <button
                  disabled={index === units.length - 1}
                  onClick={() => move(1)}
                >
                  下移此组
                </button>
                <button onClick={onlyPlatform}>本版本只测此平台</button>
                <button onClick={remove}>删除组合</button>
              </div>
            </details>
          )}
        </div>
      </div>
      {transfer && (
        <CombinationActions
          transfer={transfer}
          active={active?.id}
          title={active?.title ?? ""}
        />
      )}
      {comparing ? (
        <BuildComparison
          units={units}
          definitions={[definition]}
          editCell={editCell}
        />
      ) : (
        <>
          <div className="creator-field-tools">
            {!following && (
              <>
                <SearchField
                  icon={<StudioIcon name="search" />}
                  label="搜索字段"
                  placeholder="搜索字段名称或标识"
                  value={query}
                  onChange={onQuery}
                />
                <button aria-pressed={only} onClick={() => setOnly(!only)}>
                  只看已选{" "}
                  {peers.reduce(
                    (n, m) => n + Object.keys(m.parameters).length,
                    0,
                  )}
                </button>
              </>
            )}
            {supportsFollow && (
              <select
                data-field-key="useCurrentConfiguration"
                aria-label="取值方式"
                value={following ? "project" : "fields"}
                onChange={(event) => follow(event.target.value === "project")}
              >
                <option value="fields">指定字段</option>
                <option value="project">沿用目标工程配置</option>
              </select>
            )}
          </div>
          {following ? (
            <p className="hint">
              此组直接按本轮工程的实际配置构建，不指定字段。
            </p>
          ) : (
            <div className="studio-config-card">
              {(peers.length ? peers : [undefined]).map((member, i) => (
                <section
                  key={member?.instanceId ?? "new"}
                  data-member-id={member?.instanceId}
                >
                  {peers.length > 1 && <h4>成员 {i + 1}</h4>}
                  <BuildFieldTable
                    selectedFirst
                    hideFollow={supportsFollow}
                    definition={definition}
                    member={member}
                    term={query.trim().toLowerCase()}
                    only={only}
                    updateParam={updateParam}
                  />
                </section>
              ))}
              <p className="hint empty-fields">
                没有匹配的字段。
                <button
                  className="text-button"
                  onClick={() => {
                    onQuery("");
                    setOnly(false);
                  }}
                >
                  显示全部
                </button>
              </p>
            </div>
          )}
        </>
      )}
    </>
  );
}
