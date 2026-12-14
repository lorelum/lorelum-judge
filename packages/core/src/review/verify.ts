import type {
  DeveloperIssueCard,
  DeveloperIssueLocation,
  DeveloperPendingAuthorDecision,
  PrSnapshot,
} from "../types.js";
import { extractGroundTruthQuote, type ProjectedFileSlice } from "./projection.js";
import type { PlannedTheme } from "./themes.js";

export type VerifyFailureCode =
  | "truncated_output"
  | "invalid_json"
  | "invalid_schema"
  | "invalid_evidence";

export interface VerifiedThemePayload {
  readonly ok: true;
  readonly summary: string;
  readonly issues: readonly DeveloperIssueCard[];
  readonly authorDecisions: readonly DeveloperPendingAuthorDecision[];
}

export interface RejectedThemePayload {
  readonly ok: false;
  readonly code: VerifyFailureCode;
  /** 仅含脱敏字段位置、错误码和行号区间，绝不含模型原文或凭据 */
  readonly sanitizedReasons: readonly string[];
}

export type ThemeVerificationResult = VerifiedThemePayload | RejectedThemePayload;

const VALID_SEVERITIES = new Set(["high", "medium", "low"]);
const VALID_ATTRIBUTIONS = new Set(["introduced", "amplified", "pre_existing", "undetermined"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 仅剥离外层单个 markdown JSON 代码块围栏，不从杂乱长文中暴力猜测拼接多段 JSON。
 */
function extractSingleJsonText(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  if (fenced?.[1] !== undefined) return fenced[1].trim();
  return trimmed;
}

function isLineRangeVisible(
  slice: ProjectedFileSlice,
  side: "old" | "new",
  startLine: number,
  endLine: number,
): boolean {
  const ranges = side === "new" ? slice.visibleRanges.new : slice.visibleRanges.old;
  return ranges.some((r) => r.start <= startLine && endLine <= r.end);
}

/**
 * 确定性硬校验：核对模型单主题 JSON 输出的语法、必填字段、文件路径与可见行号范围。
 * 只要出现任意不合法条目，整组拒收（由调用方标为 failed 且 0 覆盖），绝不让幻觉发现混入报告。
 */
export function verifyThemeOutput(
  rawContent: string,
  finishReason: string | undefined,
  theme: PlannedTheme,
  snapshot: PrSnapshot,
): ThemeVerificationResult {
  if (finishReason === "length") {
    return {
      ok: false,
      code: "truncated_output",
      sanitizedReasons: ["finish_reason=length（模型回复因长度限制被截断）"],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(extractSingleJsonText(rawContent));
  } catch {
    return {
      ok: false,
      code: "invalid_json",
      sanitizedReasons: ["响应正文不是单个合法 JSON 对象"],
    };
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      code: "invalid_schema",
      sanitizedReasons: ["JSON 根节点不是对象"],
    };
  }

  const schemaErrors: string[] = [];
  const evidenceErrors: string[] = [];

  const summary = nonEmptyString(parsed.summary);
  if (!summary) schemaErrors.push("summary 缺失或为空");

  if (!Array.isArray(parsed.issues)) {
    schemaErrors.push("issues 必须是数组");
  }
  if (parsed.authorDecisions !== undefined && !Array.isArray(parsed.authorDecisions)) {
    schemaErrors.push("authorDecisions 若提供必须是数组");
  }

  if (schemaErrors.length > 0) {
    return { ok: false, code: "invalid_schema", sanitizedReasons: schemaErrors };
  }

  const sliceByPath = new Map(theme.slices.map((s) => [s.path, s]));
  const fileByPath = new Map(snapshot.files.map((f) => [f.path, f]));

  const verifiedIssues: DeveloperIssueCard[] = [];
  const rawIssues = parsed.issues as unknown[];

  for (let i = 0; i < rawIssues.length; i++) {
    const item = rawIssues[i];
    if (!isRecord(item)) {
      schemaErrors.push(`issues[${i}] 不是对象`);
      continue;
    }

    const severity = typeof item.severity === "string" ? item.severity : "";
    if (!VALID_SEVERITIES.has(severity)) {
      schemaErrors.push(`issues[${i}].severity 非法`);
    }

    const attribution = typeof item.attribution === "string" ? item.attribution : "";
    if (!VALID_ATTRIBUTIONS.has(attribution)) {
      schemaErrors.push(`issues[${i}].attribution 非法`);
    }

    const title = nonEmptyString(item.title);
    const condition = nonEmptyString(item.condition);
    const impact = nonEmptyString(item.impact);
    const direction = nonEmptyString(item.direction);
    if (!title) schemaErrors.push(`issues[${i}].title 缺失或为空`);
    if (!condition) schemaErrors.push(`issues[${i}].condition 缺失或为空`);
    if (!impact) schemaErrors.push(`issues[${i}].impact 缺失或为空`);
    if (!direction) schemaErrors.push(`issues[${i}].direction 缺失或为空`);

    if (!Array.isArray(item.locations) || item.locations.length === 0) {
      schemaErrors.push(`issues[${i}].locations 必须为非空数组`);
      continue;
    }

    const locations: DeveloperIssueLocation[] = [];
    for (let j = 0; j < item.locations.length; j++) {
      const loc = item.locations[j];
      if (!isRecord(loc)) {
        schemaErrors.push(`issues[${i}].locations[${j}] 不是对象`);
        continue;
      }

      const path = typeof loc.path === "string" && loc.path.length > 0 ? loc.path : undefined;
      const side = loc.side === "old" || loc.side === "new" ? loc.side : undefined;
      const startLine =
        typeof loc.startLine === "number" && Number.isSafeInteger(loc.startLine)
          ? loc.startLine
          : undefined;
      const endLine =
        typeof loc.endLine === "number" && Number.isSafeInteger(loc.endLine)
          ? loc.endLine
          : undefined;

      if (!path || !side || startLine === undefined || endLine === undefined) {
        schemaErrors.push(`issues[${i}].locations[${j}] 缺少合法的 path/side/startLine/endLine`);
        continue;
      }
      if (startLine < 1 || endLine < startLine) {
        evidenceErrors.push(
          `issues[${i}].locations[${j}] 行号范围非法（${startLine}..${endLine}）`,
        );
        continue;
      }

      const slice = sliceByPath.get(path);
      if (!slice) {
        evidenceErrors.push(`issues[${i}].locations[${j}] 引用了不在本主题可见清单内的路径`);
        continue;
      }

      if (!isLineRangeVisible(slice, side, startLine, endLine)) {
        evidenceErrors.push(
          `issues[${i}].locations[${j}] 引用了 ${path}（${side} 侧）可见行区间之外的行号 ${startLine}-${endLine}`,
        );
        continue;
      }

      locations.push({ path, side, startLine, endLine });
    }

    if (
      title &&
      condition &&
      impact &&
      direction &&
      VALID_SEVERITIES.has(severity) &&
      VALID_ATTRIBUTIONS.has(attribution) &&
      locations.length === item.locations.length
    ) {
      const primary = locations[0];
      const sourceFile = primary ? fileByPath.get(primary.path) : undefined;
      const quote =
        primary && sourceFile
          ? extractGroundTruthQuote(sourceFile, primary.side, primary.startLine, primary.endLine)
          : undefined;

      verifiedIssues.push({
        id: `${theme.id}-issue-${i + 1}`,
        themeId: theme.id,
        severity: severity as DeveloperIssueCard["severity"],
        title,
        attribution: attribution as DeveloperIssueCard["attribution"],
        locations,
        condition,
        impact,
        direction,
        ...(quote ? { quote } : {}),
      });
    }
  }

  const verifiedDecisions: DeveloperPendingAuthorDecision[] = [];
  const rawDecisions = (parsed.authorDecisions ?? []) as unknown[];
  for (let i = 0; i < rawDecisions.length; i++) {
    const item = rawDecisions[i];
    if (!isRecord(item)) {
      schemaErrors.push(`authorDecisions[${i}] 不是对象`);
      continue;
    }
    const question = nonEmptyString(item.question);
    const reason = nonEmptyString(item.reason);
    if (!question || !reason) {
      schemaErrors.push(`authorDecisions[${i}] 缺少非空 question 或 reason`);
      continue;
    }
    verifiedDecisions.push({
      id: `${theme.id}-decision-${i + 1}`,
      themeId: theme.id,
      question,
      reason,
    });
  }

  if (evidenceErrors.length > 0) {
    return {
      ok: false,
      code: "invalid_evidence",
      sanitizedReasons: [...evidenceErrors, ...schemaErrors],
    };
  }
  if (schemaErrors.length > 0 || !summary) {
    return { ok: false, code: "invalid_schema", sanitizedReasons: schemaErrors };
  }

  return {
    ok: true,
    summary,
    issues: verifiedIssues,
    authorDecisions: verifiedDecisions,
  };
}
