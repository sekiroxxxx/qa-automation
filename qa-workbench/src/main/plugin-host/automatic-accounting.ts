import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute, join, relative, sep, posix, win32 } from "node:path";
import { readJson } from "../files.js";
import { normalizePathKey, samePath } from "../../shared/platformPaths.js";

const pathPlatform = (value: unknown) =>
  typeof value === "string" &&
  /^[A-Za-z]:[\\/]|^[\\/]{2}[^\\/]|^[\\/]{2}\?[\\/]/.test(value)
    ? "win32"
    : "posix";
const sameNormalized = (left: unknown, right: unknown) => {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const platform =
    pathPlatform(left) === "win32" || pathPlatform(right) === "win32"
      ? "win32"
      : "posix";
  return samePath(left, right, platform);
};
import {
  caseTargetIds,
  discoveryCheckpointSchema,
  type AutomationTask,
  type CaseTargets,
  type TaskPreview,
  type TaskRequest,
} from "@qa/automation-contracts";
import type { ConfirmedScope } from "./result-accounting.js";

export function validateAutomaticPlan(
  request: TaskRequest,
  preview: TaskPreview,
  descriptor?: CaseTargets,
) {
  if (!descriptor) throw new Error("自动构建缺少版本项目标描述");
  if (!preview.canStart) return;
  const plan = preview.automaticPlan;
  const ids = caseTargetIds(request.target, descriptor);
  if (
    !plan ||
    plan.targets.length !== ids.length ||
    ids.some((id, i) => id !== plan.targets[i].targetItemId) ||
    preview.selectedCount !== ids.length ||
    preview.resolvedCount !== null ||
    preview.plannedSubmissions !== null ||
    preview.items.some(
      (item) =>
        item.status === "blocked" ||
        (item.targetItemId !== undefined && !ids.includes(item.targetItemId)),
    ) ||
    preview.expectedItems !== undefined ||
    preview.groups !== undefined
  )
    throw new Error(
      "自动预览必须冻结所选版本顺序和全平台规则，平台与提交数待发现",
    );
  const rows = request.target[descriptor.itemsKey] as Record<string, unknown>[];
  const destinations = new Set<string>();
  const root = request.target.projectRoot;
  for (const [index, { project }] of plan.targets.entries()) {
    const row = rows[index];
    if (project.source === "existing") {
      if (
        !sameNormalized(row.projectPath, project.projectPath) ||
        row.template !== undefined
      )
        throw new Error("已有工程与自动预览不一致");
    } else {
      if (
        row.projectPath !== undefined ||
        project.template !==
          (row.template ?? request.target.defaultTemplate ?? "hello-world")
      )
        throw new Error("新建工程模板与选择不一致");
      if (typeof root !== "string") throw new Error("自动建项缺少工程根目录");
      const isWin = pathPlatform(root) === "win32";
      const paths = isWin ? win32 : posix;
      const relative = paths.relative(root, project.expectedProjectPath);
      if (
        !paths.isAbsolute(root) ||
        !paths.isAbsolute(project.expectedProjectPath) ||
        !relative ||
        relative === ".." ||
        relative.startsWith(".." + paths.sep) ||
        paths.isAbsolute(relative)
      )
        throw new Error("新建工程预期路径必须位于所选根目录内");
      const normalized = normalizePathKey(
        project.expectedProjectPath,
        isWin ? "win32" : "posix",
      );
      if (destinations.has(normalized))
        throw new Error("自动版本项的新工程路径重复");
      destinations.add(normalized);
    }
  }
}

export function discoveredScope(
  task: AutomationTask,
  scope: ConfirmedScope,
  issues: string[],
  final: boolean,
): ConfirmedScope {
  const plan = scope.automaticPlan!;
  const groups: ConfirmedScope["groups"] = [],
    items: ConfirmedScope["items"] = [];
  const declarations = task.discoveries ?? [];
  const groupIds = new Set<string>(),
    itemIds = new Set<string>(),
    instanceOwners = new Map<string, string>();
  const targets = new Map(plan.targets.map((t) => [t.targetItemId, t.project]));
  const seenTargets = new Set<string>();
  for (const declaration of declarations) {
    const { targetItemId, status, platforms } = declaration;
    if (!targets.has(targetItemId) || seenTargets.has(targetItemId))
      issues.push("发现清单目标重复或超出计划：" + targetItemId);
    seenTargets.add(targetItemId);
    if (status === "pending" && platforms.length)
      issues.push("未发现的版本项含平台清单：" + targetItemId);
    if (
      (status === "interrupted" || (final && status === "pending")) &&
      !declaration.reason?.trim()
    )
      issues.push("未完成发现的版本项缺少原因：" + targetItemId);
    if (final && task.outcome === "passed") {
      if (status !== "complete")
        issues.push("发现未完成却报告通过：" + targetItemId);
      else if (!platforms.some((platform) => platform.groups.length))
        issues.push("版本未登记任何构建组合却报告通过：" + targetItemId);
      if (
        platforms.some(
          (platform) => platform.status && platform.status !== "not-applicable",
        )
      )
        issues.push("版本仍有平台受阻或未执行却报告通过：" + targetItemId);
    }
    const platformIds = new Set<string>();
    for (const platform of platforms) {
      const { platformId } = platform;
      if (platformIds.has(platformId))
        issues.push("同一版本重复登记平台：" + targetItemId + "/" + platformId);
      platformIds.add(platformId);
      if (
        !platform.groups.length &&
        (!platform.status || !platform.reason?.trim())
      )
        issues.push(
          "未构建的平台缺少结论或原因：" + targetItemId + "/" + platformId,
        );
      if (platform.groups.length && platform.status)
        issues.push("已编组平台混入未构建结论：" + platformId);
      for (const group of platform.groups) {
        if (groupIds.has(group.groupId) || !group.expectedItems.length)
          issues.push("发现组重复或缺少成员：" + group.groupId);
        groupIds.add(group.groupId);
        const memberIds = new Set<string>();
        for (const item of group.expectedItems) {
          const owner = JSON.stringify([group.groupId, item.caseId]);
          if (
            itemIds.has(item.id) ||
            (instanceOwners.has(item.instanceId) &&
              instanceOwners.get(item.instanceId) !== owner)
          )
            issues.push("发现清单的执行项或成员归属重复：" + item.id);
          itemIds.add(item.id);
          memberIds.add(item.instanceId);
          instanceOwners.set(item.instanceId, owner);
          items.push({
            ...item,
            title: item.id,
            targetItemId,
            platformId,
            groupId: group.groupId,
          });
        }
        groups.push({
          id: group.groupId,
          title: group.title,
          verification: group.verification,
          targetItemId,
          platformId,
          memberIds: [...memberIds],
        });
      }
    }
  }
  if (final && plan.targets.some((t) => !seenTargets.has(t.targetItemId)))
    issues.push("归档缺少计划中版本项的发现状态");
  if (
    final &&
    task.outcome === "passed" &&
    [...task.items, ...(task.groups ?? [])].some(
      (row) => row.status !== "passed",
    )
  )
    issues.push("本轮报告通过，但已有构建未通过");
  const descriptor = scope.caseTargets!;
  const requestedRows = scope.target?.[descriptor.itemsKey];
  const requested = new Map(
    (Array.isArray(requestedRows) ? requestedRows : []).map((row) => [
      row[descriptor.itemIdKey],
      row,
    ]),
  );
  const actual = task.actualTarget?.[descriptor.itemsKey];
  for (const row of Array.isArray(actual) ? actual : []) {
    const itemId = row?.[descriptor.itemIdKey];
    const project = targets.get(itemId);
    if (!project) continue;
    const expected =
      project.source === "template"
        ? project.expectedProjectPath
        : project.projectPath;
    const opened = declarations.some(
      (d) =>
        d.targetItemId === itemId &&
        (d.status === "complete" || d.platforms.length > 0),
    );
    const priorReceipt = requested.get(itemId)?.creationReceiptId;
    if (
      priorReceipt &&
      (opened || row.creationReceiptId) &&
      row.creationReceiptId !== priorReceipt
    )
      issues.push("重试使用的建项回执与所选工程不一致：" + itemId);
    if (
      (row.projectPath || opened) &&
      !sameNormalized(row.projectPath, expected)
    )
      issues.push("实际工程路径与预览不一致：" + itemId);
    if (
      project.source === "template" &&
      (row.creationReceiptId || row.creationStatus === "created" || opened) &&
      (!row.creationReceiptId || !sameNormalized(row.projectPath, expected))
    )
      issues.push("已建工程缺少回执或实际路径：" + itemId);
  }
  return { ...scope, groups, items };
}

// The executor writes each sealed declaration before submitting native work. A
// portable record imported on its own still has its embedded declaration.
export async function discoveryFileIssues(
  directory: string,
  task: AutomationTask,
  scope: ConfirmedScope,
  local: boolean,
  final: boolean,
): Promise<string[]> {
  const problems: string[] = [];
  for (const { targetItemId } of scope.automaticPlan!.targets) {
    const declaration = task.discoveries?.find(
      (d) => d.targetItemId === targetItemId,
    );
    const sealed = declaration && declaration.status !== "pending";
    if (!sealed && !final) continue;
    try {
      const root = await realpath(directory);
      const file = await realpath(
        join(root, "discovery", targetItemId + ".json"),
      );
      const rel = relative(root, file);
      if (!rel || rel === ".." || isAbsolute(rel) || rel.startsWith(".." + sep))
        throw new Error("文件位于本轮目录之外");
      const observed = discoveryCheckpointSchema.parse(await readJson(file));
      if (
        !sealed ||
        !isDeepStrictEqual(observed, {
          ...declaration,
          taskId: task.id,
          requestId: task.requestId,
        })
      )
        problems.push("已登记的平台清单与该轮回报不一致：" + targetItemId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (sealed && local)
          problems.push("缺少提交前登记的平台清单：" + targetItemId);
      } else
        problems.push(
          "无法核对已登记的平台清单：" + targetItemId + " · " + String(error),
        );
    }
  }
  return problems;
}
