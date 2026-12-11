import type { SourceSnapshot } from "@lorelum/judge-protocol";
import { parseJsonObject } from "../review-parser.js";
import type { SourceReadRequest } from "../sources/types.js";
import { isRecord } from "../type-guards.js";
import { CODE_STANDARDS, type PlanSelection } from "./plan.js";

export interface ContextSelection extends PlanSelection {
  readonly reads: { session: number; request: SourceReadRequest }[];
  /** Saved item IDs selected for the formal projection, in order; no reader is invoked. */
  readonly prioritize?: readonly string[];
}

const tasks: Record<string, true> = {
  inspect: true,
  overview: true,
  change: true,
  requirements: true,
  verify: true,
  recheck: true,
};
const sourceSides: Record<string, true> = { current: true, old: true, new: true };

/** Only adapter-independent rejection of returned preparation content. */
export class InvalidPreparationReply extends Error {}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

export function validatePreparationReply(
  content: string,
  source: SourceSnapshot,
  sessionCount: number,
  maxReads: number,
  listedItems?: readonly { id: string; baselineId?: string }[],
): ContextSelection {
  const parsed = parseJsonObject(content);
  if (!parsed.ok)
    throw new InvalidPreparationReply(
      `回复不是有效的单个 JSON 对象（${parsed.issues[0]?.code ?? "invalid"}）`,
    );
  const raw: unknown = parsed.value;
  if (!isRecord(raw)) throw new InvalidPreparationReply("回复不是 JSON 对象");
  const keys: Record<string, true> = {
    task: true,
    focus: true,
    standards: true,
    requirements: true,
    excluded: true,
    reads: true,
  };
  if (listedItems) keys.prioritize = true;
  if (Object.keys(raw).some((key) => !Object.hasOwn(keys, key)))
    throw new InvalidPreparationReply("回复包含未定义字段");
  if (
    typeof raw.task !== "string" ||
    !Object.hasOwn(tasks, raw.task) ||
    !stringArray(raw.focus) ||
    !stringArray(raw.standards)
  )
    throw new InvalidPreparationReply("审查任务、关注点或检查项类型无效");
  const selectedStandards = raw.standards;
  const allowed = CODE_STANDARDS.map((entry) => entry.id as string);
  if (
    raw.standards.some((id) => !allowed.includes(id)) ||
    new Set(raw.standards).size !== raw.standards.length
  )
    throw new InvalidPreparationReply("检查项未知或重复");
  if (
    !Array.isArray(raw.requirements) ||
    !Array.isArray(raw.excluded) ||
    !Array.isArray(raw.reads) ||
    raw.reads.length > maxReads
  )
    throw new InvalidPreparationReply("要求、排除项或补读列表无效，或补读数量超出上限");
  const requirements = raw.requirements.map((entry, index) => {
    if (
      !isRecord(entry) ||
      typeof entry.text !== "string" ||
      !entry.text.trim() ||
      typeof entry.source !== "string" ||
      Object.keys(entry).some((key) => key !== "text" && key !== "source")
    )
      throw new InvalidPreparationReply("要求条目格式无效");
    if (
      entry.source !== "user" &&
      !source.items.some((item) => item.id === entry.source && item.role === "requirement")
    )
      throw new InvalidPreparationReply("要求未引用获准的来源");
    return { id: `requirement-${index + 1}`, text: entry.text, source: entry.source };
  });
  const excluded = raw.excluded.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      !allowed.includes(entry.id) ||
      typeof entry.reason !== "string" ||
      !entry.reason.trim() ||
      selectedStandards.includes(entry.id) ||
      Object.keys(entry).some((key) => key !== "id" && key !== "reason")
    )
      throw new InvalidPreparationReply("排除的检查项无效或与已选检查项冲突");
    return { id: entry.id, reason: entry.reason };
  });
  if (
    new Set(excluded.map((entry) => entry.id)).size !== excluded.length ||
    allowed.some(
      (id) => !selectedStandards.includes(id) && !excluded.some((entry) => entry.id === id),
    )
  )
    throw new InvalidPreparationReply("检查项未完整选择或排除，或排除项重复");
  let prioritize: string[] | undefined;
  if (raw.prioritize !== undefined) {
    if (!listedItems || !stringArray(raw.prioritize) || raw.prioritize.length > source.items.length)
      throw new InvalidPreparationReply("材料优先级列表无效");
    prioritize = raw.prioritize;
    const available = new Set<string>();
    for (const row of listedItems) {
      available.add(row.id);
      if (row.baselineId) available.add(row.baselineId);
    }
    if (prioritize.some((id) => !available.delete(id)))
      throw new InvalidPreparationReply("引用了未列出或重复的材料 ID");
  }
  const reads = raw.reads.map((entry) => {
    if (
      !isRecord(entry) ||
      !Number.isInteger(entry.session) ||
      typeof entry.session !== "number" ||
      entry.session < 0 ||
      entry.session >= sessionCount ||
      !isRecord(entry.request)
    )
      throw new InvalidPreparationReply("补读引用了无效的来源会话");
    if (Object.keys(entry).some((key) => key !== "session" && key !== "request"))
      throw new InvalidPreparationReply("补读包含未定义字段");
    const request = entry.request;
    if (
      !["read", "list", "search"].includes(String(request.kind)) ||
      typeof request.path !== "string"
    )
      throw new InvalidPreparationReply("补读类型或文件路径无效");
    const readKeys: Record<string, true> = {
      kind: true,
      path: true,
      side: true,
      startLine: true,
      endLine: true,
      query: true,
    };
    if (Object.keys(request).some((key) => !Object.hasOwn(readKeys, key)))
      throw new InvalidPreparationReply("补读选择器包含未定义字段");
    if (
      request.side !== undefined &&
      (typeof request.side !== "string" || !Object.hasOwn(sourceSides, request.side))
    )
      throw new InvalidPreparationReply("补读指定了无效的文件版本侧");
    for (const field of ["startLine", "endLine"] as const) {
      if (
        request[field] !== undefined &&
        (typeof request[field] !== "number" ||
          !Number.isSafeInteger(request[field]) ||
          request[field] < 1)
      )
        throw new InvalidPreparationReply("补读行号无效");
    }
    if (
      typeof request.startLine === "number" &&
      typeof request.endLine === "number" &&
      request.endLine < request.startLine
    )
      throw new InvalidPreparationReply("补读结束行小于起始行");
    if (request.query !== undefined && typeof request.query !== "string")
      throw new InvalidPreparationReply("补读搜索词类型无效");
    if (
      request.kind === "search" &&
      (typeof request.query !== "string" ||
        request.query.length === 0 ||
        request.query.length > 256)
    )
      throw new InvalidPreparationReply("补读搜索词为空或超出长度上限");
    return { session: entry.session, request: request as unknown as SourceReadRequest };
  });
  return {
    task: raw.task as PlanSelection["task"],
    focus: raw.focus,
    standards: raw.standards,
    requirements,
    excluded,
    ...(prioritize === undefined ? {} : { prioritize }),
    reads,
  };
}
