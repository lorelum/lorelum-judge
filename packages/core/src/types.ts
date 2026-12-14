/**
 * @judge/core 共享纯数据结构。
 * 规则：这里只放跨模块流动的数据本身，不引入 HTTP 框架、浏览器 DOM 或任何模型 SDK 类型。
 */

export type PrFileCategory = "core" | "test" | "docs_config";
export type ReviewTier = "standard" | "fast";
export type PrFileChangeStatus = "added" | "modified" | "deleted";

/** 单侧固定版本的文件内容（行号从 1 开始计数） */
export interface PrFileContent {
  readonly side: "old" | "new";
  readonly sha: string;
  readonly text: string;
  readonly lineCount: number;
}

/** 固定版本 PR 中的单个变更文件（已完成零模型分类与静态导入扫描） */
export interface PrChangedFile {
  readonly path: string;
  readonly status: PrFileChangeStatus;
  readonly category: PrFileCategory;
  readonly moduleKey: string;
  readonly oldFile?: PrFileContent;
  readonly newFile?: PrFileContent;
  /** 本文件相对导入的目标路径（不含扩展名），用于后续语义主题聚类 */
  readonly relativeImports: readonly string[];
}

/** 采集阶段因体积超限、二进制或数量上限未能读入正文的文件 */
export interface PrOmittedFile {
  readonly path: string;
  readonly category: PrFileCategory;
  readonly reason: string;
}

/** 锁定在固定 base / head / merge-base 上的完整公开 PR 快照 */
export interface PrSnapshot {
  readonly pullUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBaseSha: string;
  readonly files: readonly PrChangedFile[];
  readonly omitted: readonly PrOmittedFile[];
  readonly fileCounts: {
    readonly total: number;
    readonly core: number;
    readonly test: number;
    readonly docsConfig: number;
  };
  readonly fetchedAt: number;
}

export type SourceErrorCode =
  | "invalid_url"
  | "private_repo"
  | "not_found"
  | "rate_limited"
  | "version_changed"
  | "integrity_mismatch"
  | "network_error"
  | "upstream_error"
  | "cancelled";

export type ThemeStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export type VerdictBadge =
  | "blocking"
  | "changes_requested"
  | "no_blocking"
  | "partial"
  | "failed"
  | "cancelled";

export interface ThemePlanItem {
  readonly id: string;
  readonly title: string;
  readonly category: PrFileCategory;
  readonly paths: readonly string[];
  readonly contextPaths: readonly string[];
  readonly estimatedChars: number;
}

export interface DeveloperIssueLocation {
  readonly path: string;
  readonly side: "old" | "new";
  readonly startLine: number;
  readonly endLine: number;
}

export interface DeveloperIssueCard {
  readonly id: string;
  readonly themeId: string;
  readonly severity: "high" | "medium" | "low";
  readonly title: string;
  readonly attribution: "introduced" | "amplified" | "pre_existing" | "undetermined";
  readonly locations: readonly DeveloperIssueLocation[];
  readonly condition: string;
  readonly impact: string;
  readonly direction: string;
  readonly quote?: string;
}

export interface DeveloperPendingAuthorDecision {
  readonly id: string;
  readonly themeId: string;
  readonly question: string;
  readonly reason: string;
}

export interface DeveloperReport {
  readonly badge: VerdictBadge;
  readonly headline: string;
  readonly summarySentences: readonly string[];
  readonly issues: readonly DeveloperIssueCard[];
  readonly pending: {
    readonly authorDecisions: readonly DeveloperPendingAuthorDecision[];
    readonly unrunAndScopeNotes: readonly string[];
  };
  readonly scope: {
    readonly pullUrl: string;
    readonly title: string;
    readonly baseSha: string;
    readonly headSha: string;
    readonly mergeBaseSha: string;
    readonly tier: ReviewTier;
    readonly totalChangedPaths: number;
    readonly collectedPaths: number;
    readonly reviewedPaths: number;
    readonly fileStatuses: readonly {
      readonly path: string;
      readonly category: PrFileCategory;
      readonly status: "reviewed" | "uncovered" | "pending" | "failed";
      readonly reason?: string;
    }[];
    readonly disclaimer: string;
  };
}
