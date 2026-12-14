import type { ModelErrorCode, ModelErrorStage } from "../model/client.js";
import type {
  DeveloperIssueCard,
  DeveloperIssueLocation,
  DeveloperPendingAuthorDecision,
  DeveloperReport,
  PrFileCategory,
  PrSnapshot,
  ThemeStatus,
  VerdictBadge,
} from "../types.js";
import type { ReviewPlan } from "./themes.js";
import type { VerifyFailureCode } from "./verify.js";

export interface ThemeFailureInfo {
  readonly kind: "model" | "verify";
  readonly code: ModelErrorCode | VerifyFailureCode;
  readonly stage: ModelErrorStage | "verify";
  readonly message: string;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
  readonly upstreamCode?: string;
  readonly requestId?: string;
  readonly sanitizedReasons?: readonly string[];
}

export interface ThemeOutcome {
  readonly themeId: string;
  readonly status: ThemeStatus;
  readonly summary?: string;
  readonly issues: readonly DeveloperIssueCard[];
  readonly authorDecisions: readonly DeveloperPendingAuthorDecision[];
  readonly failure?: ThemeFailureInfo;
  readonly durationMs?: number;
  readonly requestId?: string;
}

const STATIC_REVIEW_DISCLAIMER =
  "本次未执行候选代码或自动化测试；静态核对不代表测试已通过，也不构成修改、提交或合并授权。";

const SEVERITY_RANK: Record<DeveloperIssueCard["severity"], number> = {
  high: 0,
  medium: 1,
  low: 2,
};

const SEVERITY_LABEL: Record<DeveloperIssueCard["severity"], string> = {
  high: "阻塞",
  medium: "建议修改",
  low: "提示",
};

const ATTRIBUTION_LABEL: Record<DeveloperIssueCard["attribution"], string> = {
  introduced: "本次引入",
  amplified: "本次放大",
  pre_existing: "原有问题",
  undetermined: "待确认归因",
};

const BADGE_LABEL: Record<VerdictBadge, string> = {
  blocking: "存在阻塞",
  changes_requested: "建议修改",
  no_blocking: "未发现阻塞",
  partial: "部分完成",
  failed: "未能完成",
  cancelled: "已停止",
};

function normalizeKey(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function locationsOverlap(a: DeveloperIssueLocation, b: DeveloperIssueLocation): boolean {
  return (
    a.path === b.path && a.side === b.side && a.startLine <= b.endLine && b.startLine <= a.endLine
  );
}

function isDuplicateIssue(a: DeveloperIssueCard, b: DeveloperIssueCard): boolean {
  const hasOverlap = a.locations.some((la) => b.locations.some((lb) => locationsOverlap(la, lb)));
  return hasOverlap && normalizeKey(a.title) === normalizeKey(b.title);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function dedupeAndSortIssues(raw: readonly DeveloperIssueCard[]): DeveloperIssueCard[] {
  // 先按严重度从高到低排序，确保去重时保留更高严重度条目
  const sorted = [...raw].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const aLoc = a.locations[0];
    const bLoc = b.locations[0];
    const pathDiff = compareText(aLoc?.path ?? "", bLoc?.path ?? "");
    if (pathDiff !== 0) return pathDiff;
    return (aLoc?.startLine ?? 0) - (bLoc?.startLine ?? 0);
  });

  const kept: DeveloperIssueCard[] = [];
  for (const candidate of sorted) {
    if (!kept.some((existing) => isDuplicateIssue(existing, candidate))) {
      kept.push(candidate);
    }
  }
  return kept;
}

function dedupeAuthorDecisions(
  raw: readonly DeveloperPendingAuthorDecision[],
): DeveloperPendingAuthorDecision[] {
  const seen = new Set<string>();
  const kept: DeveloperPendingAuthorDecision[] = [];
  for (const item of raw) {
    const key = `${normalizeKey(item.question)}::${normalizeKey(item.reason)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(item);
  }
  return kept;
}

function formatLocation(loc: DeveloperIssueLocation): string {
  const range =
    loc.startLine === loc.endLine ? `${loc.startLine}` : `${loc.startLine}-${loc.endLine}`;
  return loc.side === "old" ? `${loc.path}:${range}（旧侧）` : `${loc.path}:${range}`;
}

/**
 * 基于通过校验的主题结果，构造唯一事实源的四层开发者报告。
 * 硬不变量：
 * - 仅合并 status === "completed" 的主题发现；失败/取消/未开始主题计 0 覆盖；
 * - 覆盖分母始终是固定 PR 全部变更文件数，绝不靠裁剪假装全覆盖。
 */
export function buildDeveloperReport(
  snapshot: PrSnapshot,
  plan: ReviewPlan,
  outcomes: readonly ThemeOutcome[],
): DeveloperReport {
  const outcomeById = new Map(outcomes.map((o) => [o.themeId, o]));

  let completedThemes = 0;
  let failedThemes = 0;
  let cancelledThemes = 0;

  const rawIssues: DeveloperIssueCard[] = [];
  const rawDecisions: DeveloperPendingAuthorDecision[] = [];
  const themeStatusByPath = new Map<
    string,
    { status: "reviewed" | "pending" | "failed"; reason?: string }
  >();

  for (const theme of plan.themes) {
    const outcome = outcomeById.get(theme.id);
    const status: ThemeStatus = outcome?.status ?? "pending";

    if (status === "completed") {
      completedThemes++;
      rawIssues.push(...(outcome?.issues ?? []));
      rawDecisions.push(...(outcome?.authorDecisions ?? []));
      for (const path of theme.paths) {
        themeStatusByPath.set(path, { status: "reviewed" });
      }
    } else if (status === "failed") {
      failedThemes++;
      const reason = outcome?.failure?.message ?? "本主题未通过执行或校验，未计入已审";
      for (const path of theme.paths) {
        themeStatusByPath.set(path, { status: "failed", reason });
      }
    } else if (status === "cancelled") {
      cancelledThemes++;
      for (const path of theme.paths) {
        themeStatusByPath.set(path, { status: "pending", reason: "用户停止审查，本主题未完成" });
      }
    } else {
      for (const path of theme.paths) {
        themeStatusByPath.set(path, { status: "pending", reason: "本主题尚未开始或未完成" });
      }
    }
  }

  const issues = dedupeAndSortIssues(rawIssues);
  const authorDecisions = dedupeAuthorDecisions(rawDecisions);

  const uncoveredByPath = new Map(plan.uncovered.map((u) => [u.path, u]));
  const allFileEntries = new Map<
    string,
    {
      path: string;
      category: PrFileCategory;
      status: "reviewed" | "uncovered" | "pending" | "failed";
      reason?: string;
    }
  >();

  for (const file of snapshot.files) {
    const uncovered = uncoveredByPath.get(file.path);
    if (uncovered) {
      allFileEntries.set(file.path, {
        path: file.path,
        category: file.category,
        status: "uncovered",
        reason: uncovered.reason,
      });
      continue;
    }
    const themeState = themeStatusByPath.get(file.path);
    allFileEntries.set(file.path, {
      path: file.path,
      category: file.category,
      status: themeState?.status ?? "pending",
      ...(themeState?.reason ? { reason: themeState.reason } : {}),
    });
  }

  for (const omitted of snapshot.omitted) {
    if (!allFileEntries.has(omitted.path)) {
      allFileEntries.set(omitted.path, {
        path: omitted.path,
        category: omitted.category,
        status: "uncovered",
        reason: omitted.reason,
      });
    }
  }

  const fileStatuses = [...allFileEntries.values()].sort((a, b) => compareText(a.path, b.path));
  const reviewedPaths = fileStatuses.filter((f) => f.status === "reviewed").length;
  const totalThemes = plan.themes.length;

  const highCount = issues.filter((i) => i.severity === "high").length;
  const mediumCount = issues.filter((i) => i.severity === "medium").length;
  const lowCount = issues.filter((i) => i.severity === "low").length;

  let badge: VerdictBadge;
  if (totalThemes === 0) {
    badge = "partial";
  } else if (completedThemes === totalThemes) {
    badge =
      highCount > 0 ? "blocking" : mediumCount + lowCount > 0 ? "changes_requested" : "no_blocking";
  } else if (completedThemes > 0) {
    badge = "partial";
  } else if (cancelledThemes > 0 && failedThemes === 0) {
    badge = "cancelled";
  } else {
    badge = "failed";
  }

  const summarySentences: string[] = [];
  let headline: string;

  const firstIssueTitle = issues[0]?.title ?? "高优先级问题";
  if (badge === "blocking") {
    headline = `共发现 ${issues.length} 个问题（${highCount} 阻塞${mediumCount > 0 ? ` · ${mediumCount} 建议修改` : ""}${lowCount > 0 ? ` · ${lowCount} 提示` : ""}）${authorDecisions.length > 0 ? `，另有 ${authorDecisions.length} 项待确认` : ""}`;
    summarySentences.push(
      `本次审查发现 ${highCount} 项阻塞性问题，首要关注「${firstIssueTitle}」，建议修复后再推进合并。`,
    );
    if (mediumCount + lowCount > 0) {
      summarySentences.push(
        `同时还定位到 ${mediumCount + lowCount} 项非阻塞改进建议，已在下方按严重度排序列出。`,
      );
    }
  } else if (badge === "changes_requested") {
    headline = `未发现阻塞项，共有 ${issues.length} 项建议修改或提示${authorDecisions.length > 0 ? `，另有 ${authorDecisions.length} 项待确认` : ""}`;
    summarySentences.push(
      `已完成全部 ${totalThemes} 组主题审查，未发现直接阻塞合并的严重故障，但存在 ${issues.length} 处值得优先处理的改进点（首要关注「${firstIssueTitle}」）。`,
    );
  } else if (badge === "no_blocking") {
    headline = `已完成全部 ${totalThemes} 组主题审查，未发现有证据支持的代码缺陷`;
    summarySentences.push(
      `已对 ${reviewedPaths}/${snapshot.fileCounts.total} 个变更文件完成静态代码核对，未发现阻塞性缺陷或明显回归风险。`,
    );
    summarySentences.push("静态审查不包含实际运行或测试执行，合并前仍需结合自动化测试结果确认。");
  } else if (badge === "partial") {
    headline =
      totalThemes === 0
        ? "本次 PR 变更文件均未满足单主题送审条件，未发出模型审查"
        : `已完成 ${completedThemes}/${totalThemes} 组主题（已确认 ${issues.length} 个问题），其余主题未完成`;
    summarySentences.push(
      totalThemes === 0
        ? "所有变更文件均因快速档跳过、二进制或单文件超限未送入模型，不能据此判断代码没有问题。"
        : `已完成 ${completedThemes}/${totalThemes} 组审查主题，已确认的发现完整保留在下方。仍有 ${totalThemes - completedThemes} 组主题未完成，不能据此判断其余代码没有问题。`,
    );
  } else if (badge === "cancelled") {
    headline = "审查已手动停止，尚未完成任何主题";
    summarySentences.push("本次审查在首组主题完成前被停止，未形成正式审查结论。");
  } else {
    headline = "本次审查未能得出结论";
    summarySentences.push("没有任何主题通过执行与证据校验，不能据此判断代码没有问题。");
  }

  const unrunAndScopeNotes: string[] = [STATIC_REVIEW_DISCLAIMER];
  if (plan.uncovered.length > 0) {
    const fastSkipped = plan.uncovered.filter((u) => u.reason.includes("快速速览")).length;
    const otherUncovered = plan.uncovered.length - fastSkipped;
    if (fastSkipped > 0) {
      unrunAndScopeNotes.push(
        `快速速览模式跳过了 ${fastSkipped} 个测试或文档配置文件（完整清单见底部检查范围）。`,
      );
    }
    if (otherUncovered > 0) {
      unrunAndScopeNotes.push(
        `有 ${otherUncovered} 个文件因二进制、体积超限或读取上限未送入模型（详见底部检查范围）。`,
      );
    }
  }
  if (totalThemes > 0 && completedThemes < totalThemes) {
    unrunAndScopeNotes.push(
      `仍有 ${totalThemes - completedThemes} 组审查主题未完成，涉及的变更文件未计入已审覆盖。`,
    );
  }

  return {
    badge,
    headline,
    summarySentences,
    issues,
    pending: {
      authorDecisions,
      unrunAndScopeNotes,
    },
    scope: {
      pullUrl: snapshot.pullUrl,
      title: snapshot.title,
      baseSha: snapshot.baseSha,
      headSha: snapshot.headSha,
      mergeBaseSha: snapshot.mergeBaseSha,
      tier: plan.tier,
      totalChangedPaths: snapshot.fileCounts.total,
      collectedPaths: snapshot.files.length,
      reviewedPaths,
      fileStatuses,
      disclaimer: STATIC_REVIEW_DISCLAIMER,
    },
  };
}

/**
 * 将结构化四层报告直接序列化为可复制的纯文本 Markdown（与页面所见 100% 同源）。
 */
export function formatDeveloperReportMarkdown(report: DeveloperReport): string {
  const lines: string[] = [];
  const shortBase = report.scope.baseSha.slice(0, 7);
  const shortHead = report.scope.headSha.slice(0, 7);

  // 第 1 层：顶部结论栏
  lines.push(`# [${BADGE_LABEL[report.badge]}] ${report.scope.title}`);
  lines.push("");
  lines.push(`**${report.headline}**`);
  lines.push("");
  for (const sentence of report.summarySentences) {
    lines.push(sentence);
  }

  // 第 2 层：问题列表
  lines.push("");
  lines.push(`## 问题列表（${report.issues.length}）`);
  if (report.issues.length === 0) {
    lines.push("");
    lines.push("暂无已确认的代码缺陷。");
  } else {
    for (let i = 0; i < report.issues.length; i++) {
      const issue = report.issues[i];
      if (!issue) continue;
      lines.push("");
      lines.push(
        `${i + 1}. **[${SEVERITY_LABEL[issue.severity]}] ${issue.title}** 〔${ATTRIBUTION_LABEL[issue.attribution]}〕`,
      );
      lines.push(`   - 位置：\`${issue.locations.map(formatLocation).join("`, `")}\``);
      lines.push(`   - 触发条件：${issue.condition}`);
      lines.push(`   - 实际后果：${issue.impact}`);
      lines.push(`   - 处理方向：${issue.direction}`);
    }
  }

  // 第 3 层：待确认事项
  lines.push("");
  lines.push("## 待确认事项");
  lines.push("");
  lines.push("### 需要作者确认");
  if (report.pending.authorDecisions.length === 0) {
    lines.push("- 无");
  } else {
    for (const item of report.pending.authorDecisions) {
      lines.push(`- ${item.question} — ${item.reason}`);
    }
  }

  lines.push("");
  lines.push("### 未运行验证 / 范围提示");
  for (const note of report.pending.unrunAndScopeNotes) {
    lines.push(`- ${note}`);
  }

  // 第 4 层：检查范围与版本
  lines.push("");
  lines.push("## 检查范围与版本");
  lines.push(`- PR：${report.scope.pullUrl}`);
  lines.push(
    `- 提交范围：${shortBase} → ${shortHead}（base=${report.scope.baseSha}, merge-base=${report.scope.mergeBaseSha}, head=${report.scope.headSha}）`,
  );
  lines.push(
    `- 覆盖统计：采集 ${report.scope.collectedPaths}/${report.scope.totalChangedPaths} 个变更文件，经校验已审 ${report.scope.reviewedPaths}/${report.scope.totalChangedPaths} 个变更文件（档位：${report.scope.tier === "standard" ? "标准审查" : "快速速览"}）`,
  );

  const nonReviewed = report.scope.fileStatuses.filter((f) => f.status !== "reviewed");
  if (nonReviewed.length > 0) {
    lines.push(`- 未审或受限文件（${nonReviewed.length}）：`);
    for (const f of nonReviewed) {
      lines.push(`  - \`${f.path}\`（${f.status}${f.reason ? `：${f.reason}` : ""}）`);
    }
  }

  return lines.join("\n");
}
