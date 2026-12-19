import { createHash } from "node:crypto";
import type {
  PrChangedFile,
  PrFileCategory,
  PrFileChangeStatus,
  PrFileContent,
  PrOmittedFile,
  PrSnapshot,
  SourceErrorCode,
} from "../types.js";
import {
  classifyPrFile,
  countLines,
  extractModuleKey,
  extractRelativeImports,
} from "./classify.js";

const DEFAULT_MAX_FILES = 150;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_BLOB_CONCURRENCY = 4;
const MAX_TRANSIENT_NETWORK_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 300;
const SHA40_PATTERN = /^[a-f0-9]{40}$/i;
const PULL_URL_PATTERN =
  /^https:\/\/github\.com\/(?!\.{1,2}\/)([\w.-]+)\/(?!\.{1,2}\/)([\w.-]+)\/pull\/([1-9]\d*)(?:\/(?:files|changes|commits|checks|conflicts)(?:\/[a-f\d]+)?)?\/?(?:[?#][^\s]*)?$/i;

export interface ParsedPrUrl {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly canonicalUrl: string;
}

/**
 * 解析并规范化公开 GitHub PR 链接。
 * 拒绝非 github.com 域名、含路径穿越（. / ..）或含凭据的链接。
 */
export function parsePublicPrUrl(raw: string): ParsedPrUrl | null {
  const trimmed = raw.trim();
  const match = PULL_URL_PATTERN.exec(trimmed);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  const numText = match[3];
  if (!owner || !repo || !numText) return null;
  const num = Number(numText);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  const normalizedOwner = owner.toLowerCase();
  const normalizedRepo = repo.toLowerCase();
  return {
    owner: normalizedOwner,
    repo: normalizedRepo,
    number: num,
    canonicalUrl: `https://github.com/${normalizedOwner}/${normalizedRepo}/pull/${num}`,
  };
}

export class SourceError extends Error {
  readonly code: SourceErrorCode;
  readonly httpStatus?: number;
  readonly resetAt?: string;
  readonly oldHead?: string;
  readonly newHead?: string;

  constructor(
    code: SourceErrorCode,
    message: string,
    extra?: {
      readonly httpStatus?: number;
      readonly resetAt?: string;
      readonly oldHead?: string;
      readonly newHead?: string;
    },
  ) {
    super(message);
    this.name = "SourceError";
    this.code = code;
    if (extra?.httpStatus !== undefined) this.httpStatus = extra.httpStatus;
    if (extra?.resetAt !== undefined) this.resetAt = extra.resetAt;
    if (extra?.oldHead !== undefined) this.oldHead = extra.oldHead;
    if (extra?.newHead !== undefined) this.newHead = extra.newHead;
  }
}

export interface GithubRequestEvent {
  readonly method: string;
  readonly path: string;
  readonly status?: number;
  readonly durationMs: number;
}

/** 仅靠元数据与双侧文件树就能在 2–3 秒内算出的零模型 PR 画像（早于正文下载） */
export interface PrOverview {
  readonly pullUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBaseSha: string;
  readonly fileCounts: {
    readonly total: number;
    readonly core: number;
    readonly test: number;
    readonly docsConfig: number;
  };
}

export interface FetchPublicPrOptions {
  /** 可选 GitHub Token（仅放请求头，永不写入快照、错误消息或日志） */
  readonly token?: string;
  readonly signal?: AbortSignal;
  /** 测试或自定义传输注入点，默认使用 globalThis.fetch */
  readonly fetch?: typeof globalThis.fetch;
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  /** 下载不可变 blob 时的有界并发度，默认 4（兼顾速度与避免触发网络抖动或 GitHub 二级限流） */
  readonly concurrency?: number;
  /** 仅用于只读 GET 瞬时网络中断的重试基础等待毫秒数，默认 300（不重试任何 HTTP 4xx/429/5xx） */
  readonly retryDelayMs?: number;
  /** 拉完双侧目录树后立即回调，用于前 3–5 秒快速画像展示 */
  readonly onOverview?: (overview: PrOverview) => void;
  readonly onRequest?: (event: GithubRequestEvent) => void;
}

interface GithubPrMetadata {
  readonly title: string;
  readonly body: string;
  readonly baseRepo: string;
  readonly headRepo: string;
  readonly baseSha: string;
  readonly headSha: string;
}

interface GitTreeEntry {
  readonly path: string;
  readonly type: string;
  readonly mode: string;
  readonly sha: string;
  readonly size?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new SourceError("cancelled", "读取 PR 已取消。"));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SourceError("cancelled", "读取 PR 已取消。"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function verifyGitBlobSha(bytes: Buffer, expectedSha: string): boolean {
  const actual = createHash("sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");
  return actual.toLowerCase() === expectedSha.toLowerCase();
}

function decodeUtf8Text(bytes: Buffer): string | null {
  // 含 NUL 字节视为二进制文件，不送入代码审查
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function categoryRank(category: PrFileCategory): number {
  if (category === "core") return 0;
  if (category === "test") return 1;
  return 2;
}

/**
 * 锁定公开 GitHub PR 的固定版本，读取双侧变更源码并完成零模型画像。
 * 过程：
 * 1. 拉取 PR 元数据并校验基础库与来源库均为公开仓库；
 * 2. 拉取 merge-base 确定精确对比基线；
 * 3. 拉取双侧递归文件树，确定性找出全部新增/修改/删除文件；
 * 4. 按不可变 blob SHA 读取源码并校验 Git SHA-1 完整性；
 * 5. 读取完成后复核远端 headSha，若期间出现新提交则立刻中止并报版本漂移。
 */
export async function fetchPublicPrSnapshot(
  rawUrl: string,
  options: FetchPublicPrOptions = {},
): Promise<PrSnapshot> {
  const parsed = parsePublicPrUrl(rawUrl);
  if (!parsed) {
    throw new SourceError(
      "invalid_url",
      "请输入有效的公开 GitHub PR 链接（形如 https://github.com/owner/repo/pull/123）。",
    );
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  const signal = options.signal;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const concurrency = Math.max(1, Math.min(12, options.concurrency ?? DEFAULT_BLOB_CONCURRENCY));
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const repoFullName = `${parsed.owner}/${parsed.repo}`;

  const apiGet = async (path: string): Promise<unknown> => {
    if (signal?.aborted) throw new SourceError("cancelled", "读取 PR 已取消。");
    const startedAt = Date.now();
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "lorelum-judge-v2",
    };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;

    // 仅在未收到任何 HTTP 响应的瞬时网络异常时对只读 GET 重试最多 2 次；
    // 绝不重试 403/404/429 或任何上游 HTTP 状态码。
    let response: Response | undefined;
    for (let attempt = 0; attempt <= MAX_TRANSIENT_NETWORK_RETRIES; attempt++) {
      try {
        response = await fetchImpl(`https://api.github.com${path}`, {
          method: "GET",
          headers,
          redirect: "error",
          ...(signal ? { signal } : {}),
        });
        break;
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw new SourceError("cancelled", "读取 PR 已取消。");
        }
        if (attempt < MAX_TRANSIENT_NETWORK_RETRIES) {
          await sleepWithAbort(retryDelayMs * 3 ** attempt, signal);
          continue;
        }
        throw new SourceError("network_error", "连接 GitHub API 失败，请检查网络后重试。");
      }
    }
    if (!response) {
      throw new SourceError("network_error", "连接 GitHub API 失败，请检查网络后重试。");
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    options.onRequest?.({ method: "GET", path, status: response.status, durationMs });

    if (!response.ok) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      const resetHeader = response.headers.get("x-ratelimit-reset");
      const resetAt =
        resetHeader && /^\d{1,12}$/.test(resetHeader)
          ? new Date(Number(resetHeader) * 1000).toISOString()
          : undefined;
      await response.body?.cancel().catch(() => {});

      if (response.status === 404) {
        throw new SourceError("not_found", "未找到该 PR，请核对链接并确认仓库为公开可访问仓库。", {
          httpStatus: 404,
        });
      }
      if ((response.status === 403 || response.status === 429) && remaining === "0") {
        throw new SourceError(
          "rate_limited",
          resetAt
            ? `GitHub API 配额已用完（预计重置时间：${resetAt}）。`
            : "GitHub API 配额已用完，请配置 GitHub Token 或稍后再试。",
          { httpStatus: response.status, ...(resetAt ? { resetAt } : {}) },
        );
      }
      throw new SourceError(
        "upstream_error",
        `GitHub API 返回异常状态（HTTP ${response.status}）。`,
        {
          httpStatus: response.status,
        },
      );
    }

    try {
      return await response.json();
    } catch {
      throw new SourceError("upstream_error", "GitHub API 返回了无法解析的 JSON 响应。", {
        httpStatus: response.status,
      });
    }
  };

  const readPrMetadata = async (): Promise<GithubPrMetadata> => {
    const raw = await apiGet(`/repos/${repoFullName}/pulls/${parsed.number}`);
    if (!isRecord(raw) || !isRecord(raw.base) || !isRecord(raw.head)) {
      throw new SourceError("upstream_error", "GitHub 返回的 PR 元数据不完整。");
    }
    const baseRepoObj = raw.base.repo;
    const headRepoObj = raw.head.repo;
    if (!isRecord(baseRepoObj) || !isRecord(headRepoObj)) {
      throw new SourceError("upstream_error", "无法核验该 PR 的基础仓库与来源仓库。");
    }
    if (baseRepoObj.private !== false || headRepoObj.private !== false) {
      throw new SourceError("private_repo", "仅支持公开 PR，基础仓库和来源仓库都必须公开可见。");
    }
    const baseSha = typeof raw.base.sha === "string" ? raw.base.sha : "";
    const headSha = typeof raw.head.sha === "string" ? raw.head.sha : "";
    const baseRepo = typeof baseRepoObj.full_name === "string" ? baseRepoObj.full_name : "";
    const headRepo = typeof headRepoObj.full_name === "string" ? headRepoObj.full_name : "";
    if (!SHA40_PATTERN.test(baseSha) || !SHA40_PATTERN.test(headSha) || !baseRepo || !headRepo) {
      throw new SourceError("upstream_error", "PR 提交版本信息格式异常，无法安全固定版本。");
    }
    const title =
      typeof raw.title === "string" && raw.title.trim().length > 0
        ? raw.title
            .replace(/[\r\n\0]+/g, " ")
            .trim()
            .slice(0, 160)
        : `${parsed.owner}/${parsed.repo}#${parsed.number}`;
    const body = typeof raw.body === "string" ? raw.body.slice(0, 8_000) : "";
    return { title, body, baseRepo, headRepo, baseSha, headSha };
  };

  const readTree = async (repo: string, sha: string): Promise<Map<string, GitTreeEntry>> => {
    const raw = await apiGet(`/repos/${repo}/git/trees/${sha}?recursive=1`);
    if (!isRecord(raw) || !Array.isArray(raw.tree)) {
      throw new SourceError("upstream_error", `无法读取提交 ${sha.slice(0, 7)} 的文件树。`);
    }
    const map = new Map<string, GitTreeEntry>();
    for (const item of raw.tree) {
      if (!isRecord(item)) continue;
      if (item.type !== "blob") continue;
      if (typeof item.path !== "string" || typeof item.sha !== "string") continue;
      const mode = typeof item.mode === "string" ? item.mode : "100644";
      const size = typeof item.size === "number" ? item.size : undefined;
      map.set(item.path, {
        path: item.path,
        type: "blob",
        mode,
        sha: item.sha,
        ...(size !== undefined ? { size } : {}),
      });
    }
    return map;
  };

  const readBlob = async (
    repo: string,
    expectedSha: string,
    side: "old" | "new",
  ): Promise<{ ok: true; content: PrFileContent } | { ok: false; reason: string }> => {
    const raw = await apiGet(`/repos/${repo}/git/blobs/${expectedSha}`);
    if (!isRecord(raw) || typeof raw.content !== "string") {
      return { ok: false, reason: "GitHub 未返回可读的文件内容" };
    }
    const encoding = raw.encoding === "base64" ? "base64" : "utf8";
    const bytes =
      encoding === "base64"
        ? Buffer.from(raw.content.replace(/\s+/g, ""), "base64")
        : Buffer.from(raw.content, "utf8");

    if (bytes.byteLength > maxFileBytes) {
      return {
        ok: false,
        reason: `单文件体积（${bytes.byteLength.toLocaleString("en-US")} 字节）超出读取上限`,
      };
    }
    if (!verifyGitBlobSha(bytes, expectedSha)) {
      throw new SourceError(
        "integrity_mismatch",
        `文件对象 ${expectedSha.slice(0, 7)} 未通过 Git SHA-1 完整性校验，已停止读取。`,
      );
    }
    const text = decodeUtf8Text(bytes);
    if (text === null) {
      return { ok: false, reason: "二进制或非 UTF-8 文本文件，不纳入静态代码审查" };
    }
    return {
      ok: true,
      content: {
        side,
        sha: expectedSha,
        text,
        lineCount: countLines(text),
      },
    };
  };

  // 1. 拉取 PR 元数据并锁死版本
  const meta = await readPrMetadata();

  // 2. 确定 merge-base（跨 fork 时按 owner:sha 语法对比）
  let mergeBaseSha = meta.baseSha;
  const headRef =
    meta.baseRepo.toLowerCase() === meta.headRepo.toLowerCase()
      ? meta.headSha
      : `${meta.headRepo.split("/")[0]}:${meta.headSha}`;
  const compared = await apiGet(
    `/repos/${meta.baseRepo}/compare/${meta.baseSha}...${encodeURIComponent(headRef)}`,
  );
  if (
    isRecord(compared) &&
    isRecord(compared.merge_base_commit) &&
    typeof compared.merge_base_commit.sha === "string" &&
    SHA40_PATTERN.test(compared.merge_base_commit.sha)
  ) {
    mergeBaseSha = compared.merge_base_commit.sha;
  }

  // 3. 拉取双侧递归文件树并计算确定性变更清单
  const [oldTree, newTree] = await Promise.all([
    readTree(meta.baseRepo, mergeBaseSha),
    readTree(meta.headRepo, meta.headSha),
  ]);

  interface PendingChange {
    readonly path: string;
    readonly status: PrFileChangeStatus;
    readonly category: PrFileCategory;
    readonly oldEntry?: GitTreeEntry;
    readonly newEntry?: GitTreeEntry;
  }

  const pendingChanges: PendingChange[] = [];
  const allPaths = new Set([...oldTree.keys(), ...newTree.keys()]);
  for (const path of allPaths) {
    const oldEntry = oldTree.get(path);
    const newEntry = newTree.get(path);
    if (oldEntry && newEntry && oldEntry.sha === newEntry.sha && oldEntry.mode === newEntry.mode) {
      continue;
    }
    const status: PrFileChangeStatus = !oldEntry ? "added" : !newEntry ? "deleted" : "modified";
    pendingChanges.push({
      path,
      status,
      category: classifyPrFile(path),
      ...(oldEntry ? { oldEntry } : {}),
      ...(newEntry ? { newEntry } : {}),
    });
  }

  pendingChanges.sort(
    (a, b) => categoryRank(a.category) - categoryRank(b.category) || a.path.localeCompare(b.path),
  );

  let coreCount = 0;
  let testCount = 0;
  let docsConfigCount = 0;
  for (const entry of pendingChanges) {
    if (entry.category === "core") coreCount++;
    else if (entry.category === "test") testCount++;
    else docsConfigCount++;
  }

  const fileCounts = {
    total: pendingChanges.length,
    core: coreCount,
    test: testCount,
    docsConfig: docsConfigCount,
  };

  // 双侧目录树已对比完成，立刻发出早期画像回调（此时尚未下载任何正文 blob）
  options.onOverview?.({
    pullUrl: parsed.canonicalUrl,
    owner: parsed.owner,
    repo: parsed.repo,
    number: parsed.number,
    title: meta.title,
    baseSha: meta.baseSha,
    headSha: meta.headSha,
    mergeBaseSha,
    fileCounts,
  });

  // 4. 有界并发读取双侧固定 blob，按原始槽位收集，保证输出顺序 100% 确定性
  type SlotResult =
    | { readonly kind: "file"; readonly file: PrChangedFile }
    | { readonly kind: "omitted"; readonly omitted: PrOmittedFile };

  const slots: (SlotResult | undefined)[] = new Array(pendingChanges.length);
  const readableIndices: number[] = [];

  for (let i = 0; i < pendingChanges.length; i++) {
    const change = pendingChanges[i];
    if (!change) continue;
    if (readableIndices.length >= maxFiles) {
      slots[i] = {
        kind: "omitted",
        omitted: {
          path: change.path,
          category: change.category,
          reason: `超出单次采集文件数量上限（${maxFiles} 个），未读入正文`,
        },
      };
      continue;
    }
    const oldTooBig = change.oldEntry?.size !== undefined && change.oldEntry.size > maxFileBytes;
    const newTooBig = change.newEntry?.size !== undefined && change.newEntry.size > maxFileBytes;
    if (oldTooBig || newTooBig) {
      slots[i] = {
        kind: "omitted",
        omitted: {
          path: change.path,
          category: change.category,
          reason: `单文件体积超出读取上限（${Math.round(maxFileBytes / 1024)} KB），未读入正文`,
        },
      };
      continue;
    }
    readableIndices.push(i);
  }

  let cursor = 0;
  let workerError: unknown;
  const worker = async () => {
    while (workerError === undefined) {
      const pos = cursor++;
      const slotIndex = readableIndices[pos];
      if (slotIndex === undefined) return;
      const change = pendingChanges[slotIndex];
      if (!change) continue;

      try {
        let oldFile: PrFileContent | undefined;
        let newFile: PrFileContent | undefined;
        let omitReason: string | undefined;

        if (change.oldEntry) {
          const res = await readBlob(meta.baseRepo, change.oldEntry.sha, "old");
          if (res.ok) oldFile = res.content;
          else omitReason = res.reason;
        }
        if (!omitReason && change.newEntry) {
          const res = await readBlob(meta.headRepo, change.newEntry.sha, "new");
          if (res.ok) newFile = res.content;
          else omitReason = res.reason;
        }

        if (omitReason) {
          slots[slotIndex] = {
            kind: "omitted",
            omitted: {
              path: change.path,
              category: change.category,
              reason: omitReason,
            },
          };
        } else {
          const importText = newFile?.text ?? oldFile?.text ?? "";
          slots[slotIndex] = {
            kind: "file",
            file: {
              path: change.path,
              status: change.status,
              category: change.category,
              moduleKey: extractModuleKey(change.path),
              ...(oldFile ? { oldFile } : {}),
              ...(newFile ? { newFile } : {}),
              relativeImports: extractRelativeImports(change.path, importText),
            },
          };
        }
      } catch (error) {
        workerError = error;
        return;
      }
    }
  };

  const workerCount = Math.min(concurrency, readableIndices.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (workerError !== undefined) throw workerError;

  const files: PrChangedFile[] = [];
  const omitted: PrOmittedFile[] = [];
  for (const slot of slots) {
    if (!slot) continue;
    if (slot.kind === "file") files.push(slot.file);
    else omitted.push(slot.omitted);
  }

  // 5. 最终核验：读取期间 PR 不能发生新提交（防止版本漂移）
  const latest = await readPrMetadata();
  if (latest.headSha !== meta.headSha || latest.baseSha !== meta.baseSha) {
    throw new SourceError(
      "version_changed",
      `读取期间该 PR 已产生新提交（${meta.headSha.slice(0, 7)} → ${latest.headSha.slice(0, 7)}），已停止以避免新旧版本混杂。`,
      { oldHead: meta.headSha, newHead: latest.headSha },
    );
  }

  return {
    pullUrl: parsed.canonicalUrl,
    owner: parsed.owner,
    repo: parsed.repo,
    number: parsed.number,
    title: meta.title,
    body: meta.body,
    baseSha: meta.baseSha,
    headSha: meta.headSha,
    mergeBaseSha,
    files,
    omitted,
    fileCounts,
    fetchedAt: Date.now(),
  };
}
