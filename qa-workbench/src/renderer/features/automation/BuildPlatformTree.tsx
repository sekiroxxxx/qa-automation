import { SearchField } from "../../components/Controls";
import { useId } from "react";
import type {
  CaseDefinition,
  PrepareCasesResult,
} from "@qa/automation-contracts";
import {
  diagnosticStatus,
  preparationDiagnostics,
} from "./preparationDiagnostics";
import { StudioIcon } from "./StudioIcon";
import type { BuildUnit } from "./buildStudioModel";

const categories = [
  { id: "native", title: "终端" },
  { id: "game", title: "应用" },
  { id: "gi", title: "场景" },
  { id: "other", title: "其他平台" },
] as const;

export function creatorPlatformCategory(definition: CaseDefinition) {
  const platform = definition.source?.context.platform;
  const id =
    platform && typeof platform === "object" && "categoryId" in platform
      ? platform.categoryId
      : undefined;
  return categories.find((category) => category.id === id)?.id ?? "other";
}

type PlatformRow = {
  id: string;
  title: string;
  category: (typeof categories)[number]["id"];
  groups: BuildUnit[];
  includeProject?: () => void;
  selected: boolean;
  matches: boolean;
  hits: { key: string; title: string }[];
};

export function CreatorCaseTree({
  rows,
  preparation,
  diagnostics = preparation?.diagnostics ?? [],
  current,
  currentGroup,
  excluded,
  query,
  search,
  folded,
  categoriesFolded,
  foldCategory,
  groupSelection,
  toggle,
  choose,
  blank,
  include,
}: {
  rows: PlatformRow[];
  preparation?: PrepareCasesResult;
  diagnostics?: PrepareCasesResult["diagnostics"];
  current?: string;
  currentGroup?: string;
  excluded: Set<string>;
  query: string;
  search: (term: string) => void;
  folded?: string[];
  categoriesFolded?: Record<string, boolean>;
  foldCategory?: (id: string, folded: boolean) => void;
  groupSelection?: (ids: string[], off: boolean) => void;
  toggle: (closed: string[]) => void;
  choose: (u: BuildUnit, id: string) => void;
  blank: (p: string) => void;
  include: (id: string, off: boolean) => void;
}) {
  const closed =
    folded ??
    (rows.length > 4
      ? rows.filter((p) => p.id !== current).map((p) => p.id)
      : []);
  const allClosed = rows.every((p) => categoriesFolded?.[p.category] === true);
  const term = query.trim().toLowerCase();
  const groups = rows.flatMap((p) => p.groups);
  const matches = rows.flatMap((p) => {
    if (!term || [p.title, p.id].some((x) => x.toLowerCase().includes(term)))
      return [p];
    const filtered = p.groups.filter((g) =>
      g.title.toLowerCase().includes(term),
    );
    return filtered.length ? [{ ...p, groups: filtered }] : [];
  });
  // An old group may keep a row after the latest catalog lost that platform.
  const missing = new Map<string, typeof diagnostics>();
  for (const issue of diagnostics) {
    const id = issue.platformId ?? issue.targetId;
    if (
      !id ||
      rows.some((row) => row.id === id) ||
      (term && !id.toLowerCase().includes(term))
    )
      continue;
    const issues = missing.get(id) ?? [];
    issues.push(issue);
    missing.set(id, issues);
  }
  const labels = {
    partial: "部分可用",
    unknown: "待核对",
    blocked: "受阻",
    "not-applicable": "不适用",
  };
  return (
    <section className="creator-case-tree" aria-label="平台与组合">
      <div className="creator-tree-title">
        <strong>平台与组合</strong>
        <small>
          已选 {groups.filter((g) => !excluded.has(g.id)).length} 组
        </small>
        {!term && (
          <button
            className="text-button"
            onClick={() => {
              for (const c of categories) foldCategory?.(c.id, !allClosed);
              toggle(allClosed ? [] : rows.map((p) => p.id));
            }}
          >
            {allClosed ? "全部展开" : "全部收起"}
          </button>
        )}
      </div>
      <SearchField
        icon={<StudioIcon name="search" />}
        className="studio-tree-search"
        value={query}
        onChange={search}
        placeholder="搜索平台或组合"
      />
      <div className="creator-branches">
        {categories.map((c) => {
          const subset = matches.filter(
            (row) => (row.category ?? "other") === c.id,
          );
          if (!subset.length) return null;
          const show =
            !!term ||
            !(
              categoriesFolded?.[c.id] ?? !subset.some((p) => p.id === current)
            );
          return (
            <section key={c.id}>
              <button
                className="v4-category"
                disabled={!!term}
                aria-expanded={show}
                onClick={() => foldCategory?.(c.id, show)}
              >
                <StudioIcon name={show ? "down" : "next"} />
                {c.title}
                <small>
                  {
                    subset.filter((p) =>
                      p.groups.some((g) => !excluded.has(g.id)),
                    ).length
                  }{" "}
                  / {subset.length}
                </small>
              </button>
              {show &&
                subset.map((row) => {
                  const expanded = !!term || !closed.includes(row.id);
                  const items = row.groups;
                  const count = items.filter((g) => !excluded.has(g.id)).length;
                  const issues = diagnostics.filter(
                    (d) => (d.platformId ?? d.targetId) === row.id,
                  );
                  const problem = issues.length
                    ? diagnosticStatus(
                        issues,
                        preparation?.status !== "failed" &&
                          !!preparation?.definitions.some((d) => {
                            const p = d.source?.context.platform;
                            return (
                              p &&
                              typeof p === "object" &&
                              "platformId" in p &&
                              p.platformId === row.id
                            );
                          }),
                      )
                    : undefined;
                  return (
                    <section
                      key={row.id}
                      aria-label={row.title}
                      className="creator-branch"
                      data-active={current === row.id}
                    >
                      <div className="v4-platform" data-groups={!!items.length}>
                        {(items.length > 0 || row.includeProject) && (
                          <input
                            type="checkbox"
                            aria-label={
                              (items.length
                                ? "选入平台 "
                                : "沿用工程配置选入 ") + row.title
                            }
                            title={
                              items.length
                                ? undefined
                                : "沿用目标工程配置，选入本轮构建"
                            }
                            checked={!!items.length && count === items.length}
                            ref={(el) => {
                              if (el)
                                el.indeterminate =
                                  count > 0 && count < items.length;
                            }}
                            onChange={
                              row.includeProject ??
                              ((e) =>
                                groupSelection?.(
                                  items.map((g) => g.id),
                                  !e.target.checked,
                                ))
                            }
                          />
                        )}
                        <button
                          className="branch-open"
                          title={row.title}
                          aria-expanded={items.length ? expanded : undefined}
                          disabled={!!term && !!items.length}
                          onClick={() => {
                            if (!items.length) {
                              blank(row.id);
                              return;
                            }
                            toggle(
                              expanded
                                ? [...closed, row.id]
                                : closed.filter((id) => id !== row.id),
                            );
                          }}
                        >
                          <StudioIcon
                            name={
                              items.length
                                ? expanded
                                  ? "down"
                                  : "next"
                                : /android|mobile|ios|wechat|douyin|huawei|vivo|oppo|alipay/i.test(
                                      row.id,
                                    )
                                  ? "phone"
                                  : "device"
                            }
                          />
                          <span>{row.title}</span>
                          <small
                            data-issue={problem}
                            title={
                              problem
                                ? preparationDiagnostics(
                                    issues,
                                    preparation,
                                  ).join("\n")
                                : undefined
                            }
                          >
                            {problem
                              ? labels[problem]
                              : items.length
                                ? items.filter((g) => !excluded.has(g.id))
                                    .length +
                                  "/" +
                                  items.length
                                : "未配置"}
                          </small>
                        </button>
                      </div>
                      {expanded && items.length > 0 && (
                        <div className="branch-leaves">
                          {items.map((g) => (
                            <div
                              className="case-tree-leaf"
                              key={g.id}
                              data-current={
                                row.id === current && g.id === currentGroup
                              }
                            >
                              <label>
                                <input
                                  type="checkbox"
                                  aria-label={"选入组合 " + g.title}
                                  checked={!excluded.has(g.id)}
                                  onChange={(e) =>
                                    include(g.id, !e.target.checked)
                                  }
                                />
                              </label>
                              <button
                                aria-pressed={
                                  row.id === current && g.id === currentGroup
                                }
                                title={g.title}
                                onClick={() => choose(g, row.id)}
                              >
                                {g.title}
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  );
                })}
            </section>
          );
        })}
        {!!missing.size && (
          <section className="missing-platforms">
            <h4>未读取到定义的平台</h4>
            {[...missing].map(([id, issues]) => (
              <details key={id}>
                <summary>
                  <span>{id}</span>
                  <small>{labels[diagnosticStatus(issues, false)]}</small>
                </summary>
                {preparationDiagnostics(issues, preparation).map((line, i) => (
                  <p key={i}>{line}</p>
                ))}
              </details>
            ))}
          </section>
        )}
        {!matches.length && !missing.size && (
          <small role="status">未找到匹配项</small>
        )}
      </div>
    </section>
  );
}
export function BuildPlatformTree({
  rows,
  query,
  onQuery,
  current,
  currentGroup,
  grouped,
  preparing,
  reviewing,
  foldedCategories,
  foldedPlatforms,
  setCategoryFolded,
  setPlatformFolded,
  choosePlatform,
  includePlatform,
  chooseGroup,
  chooseField,
}: {
  rows: PlatformRow[];
  query: string;
  onQuery: (value: string) => void;
  current?: string;
  currentGroup?: string;
  grouped: boolean;
  preparing: boolean;
  reviewing: boolean;
  foldedCategories?: Record<string, boolean>;
  foldedPlatforms?: string[];
  setCategoryFolded: (id: string, folded: boolean) => void;
  setPlatformFolded: (id: string, folded: boolean) => void;
  choosePlatform: (id: string) => void;
  includePlatform: (id: string, included: boolean) => void;
  chooseGroup: (unit: BuildUnit, platform: string) => void;
  chooseField: (key: string, platform: string) => void;
}) {
  const treeId = useId();
  const term = query.trim().toLowerCase();
  const matches = rows.filter(
    (row) =>
      row.matches ||
      (grouped &&
        categories.some(
          (category) =>
            category.id === row.category &&
            category.title.toLowerCase().includes(term),
        )),
  );

  function platformRow(row: PlatformRow) {
    const folded = !!foldedPlatforms?.includes(row.id);
    const expanded = !!term || !folded;
    const groupsId = treeId + "-platform-" + encodeURIComponent(row.id);
    return (
      <div key={row.id}>
        <div className="studio-platform" data-current={row.id === current}>
          {row.groups.length > 0 ? (
            <button
              type="button"
              className="studio-platform-chevron"
              aria-label={row.title + "的组合"}
              aria-expanded={expanded}
              aria-controls={groupsId}
              disabled={reviewing || !!term}
              onClick={() => setPlatformFolded(row.id, expanded)}
            >
              <span aria-hidden="true">{expanded ? "⌄" : "›"}</span>
            </button>
          ) : (
            <span className="studio-platform-chevron" aria-hidden="true" />
          )}
          <button
            type="button"
            className="studio-platform-open"
            aria-current={row.id === current ? true : undefined}
            disabled={reviewing}
            onClick={() => choosePlatform(row.id)}
          >
            <StudioIcon
              name={/android|mobile|ios/i.test(row.id) ? "phone" : "device"}
            />
            <span className="studio-platform-name">{row.title}</span>
            <small>{row.groups.length} 组</small>
          </button>
          <label className="studio-platform-check">
            <input
              aria-label={"选入" + row.title}
              type="checkbox"
              disabled={reviewing}
              checked={row.selected}
              onChange={(event) =>
                includePlatform(row.id, event.target.checked)
              }
            />
          </label>
        </div>
        {row.groups.length > 0 && (
          <div id={groupsId} className="studio-tree-groups" hidden={!expanded}>
            {row.groups.map((group) => (
              <button
                key={group.id}
                type="button"
                aria-pressed={row.id === current && group.id === currentGroup}
                disabled={reviewing}
                onClick={() => chooseGroup(group, row.id)}
              >
                <StudioIcon name="materials" />
                {group.title}
              </button>
            ))}
          </div>
        )}
        {!!term &&
          row.hits.map((hit) => (
            <button
              type="button"
              className="studio-hit text-button"
              key={hit.key}
              disabled={reviewing}
              onClick={() => chooseField(hit.key, row.id)}
            >
              ↳ {hit.title}
            </button>
          ))}
      </div>
    );
  }

  return (
    <>
      <div className="studio-tree-title">
        <h3>平台与组合</h3>
        <small role={term ? "status" : undefined}>
          {preparing && !rows.length
            ? "正在读取平台"
            : term
              ? matches.length + " / " + rows.length + " 个平台"
              : rows.length + " 个平台"}
        </small>
      </div>
      <label className="studio-tree-search">
        <StudioIcon name="search" />
        <input
          aria-label="查找平台、组合或字段"
          placeholder="查找平台、组合或字段"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
        />
      </label>
      {grouped
        ? categories.map((category) => {
            const platforms = matches.filter(
              (row) => row.category === category.id,
            );
            if (!platforms.length) return null;
            const folded =
              foldedCategories?.[category.id] ??
              !platforms.some((row) => row.id === current);
            const expanded = !!term || !folded;
            const contentId = treeId + "-" + category.id;
            return (
              <section
                key={category.id}
                className="studio-platform-category"
                aria-label={category.title}
              >
                <button
                  type="button"
                  className="studio-rail-disclosure"
                  aria-expanded={expanded}
                  aria-controls={contentId}
                  disabled={!!term}
                  onClick={() => setCategoryFolded(category.id, expanded)}
                >
                  <span aria-hidden="true">{expanded ? "⌄" : "›"}</span>
                  <strong>{category.title}</strong>
                  <small>{platforms.length} 个平台</small>
                </button>
                <div id={contentId} hidden={!expanded}>
                  {expanded && platforms.map(platformRow)}
                </div>
              </section>
            );
          })
        : matches.map(platformRow)}
      {term && !matches.length ? (
        <small className="hint" role="status">
          未找到匹配项
        </small>
      ) : !rows.length && !preparing ? (
        <small>获取用例后显示平台</small>
      ) : null}
    </>
  );
}
