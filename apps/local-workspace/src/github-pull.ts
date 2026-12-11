import { parsePullRequestUrl } from "./review-input.js";
import { WorkspaceRejection } from "./workspace-contract.js";

const githubConnectionErrors: Record<string, string> = {
  UNKNOWN_CERTIFICATE_VERIFICATION_ERROR: "TLS 握手失败",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "证书链校验失败",
  CERT_HAS_EXPIRED: "证书已过期",
  ECONNRESET: "连接被重置",
  ETIMEDOUT: "连接超时",
  ENOTFOUND: "域名解析失败",
  EAI_AGAIN: "域名解析暂时失败",
  ECONNREFUSED: "连接被拒绝",
};

function isRepositoryRef(
  value: unknown,
): value is { sha?: unknown; repo: { full_name: string; private: boolean } } {
  if (typeof value !== "object" || value === null || !("repo" in value)) return false;
  const { repo } = value;
  return (
    typeof repo === "object" &&
    repo !== null &&
    "full_name" in repo &&
    typeof repo.full_name === "string" &&
    "private" in repo &&
    typeof repo.private === "boolean"
  );
}

export async function pullRequestRepositories(
  url: string,
  signal: AbortSignal,
  token: string | undefined,
  request: typeof fetch = fetch,
) {
  const pull = parsePullRequestUrl(url);
  if (!pull) return { error: "Target must be a public GitHub pull request URL" };
  const repository = `${pull.owner}/${pull.repo}`;
  const headers = new Headers({ Accept: "application/vnd.github+json" });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  let response: Response;
  try {
    response = await request(`https://api.github.com/repos/${repository}/pulls/${pull.number}`, {
      headers,
      redirect: "manual",
      signal,
    });
  } catch (error) {
    if (error instanceof WorkspaceRejection) throw error;
    if (signal.aborted || (error instanceof Error && error.name === "AbortError"))
      return { error: "读取 PR 已取消。" };
    const transport = error as { code?: unknown; cause?: { code?: unknown } } | null;
    for (const code of [transport?.code, transport?.cause?.code]) {
      if (typeof code === "string" && Object.hasOwn(githubConnectionErrors, code))
        return {
          transportFailure: true,
          traceCode: code,
          error: `连接 api.github.com 时${githubConnectionErrors[code]}（${code}），未收到 HTTP 响应。`,
        };
    }
    return {
      transportFailure: true,
      traceCode: "github_network_error",
      error: "请求 api.github.com 时连接失败，未收到 HTTP 响应。",
    };
  }
  try {
    if (!response.ok) {
      const status = response.status;
      const reset = response.headers.get("x-ratelimit-reset");
      const limited = response.headers.get("x-ratelimit-remaining") === "0";
      const retryAfter = reset && /^\d{1,10}$/.test(reset) ? Number(reset) * 1000 : 0;
      // A closed response body does not change the observed HTTP status.
      await response.body?.cancel().catch(() => {});
      const resetTime = retryAfter ? `（${new Date(retryAfter).toISOString()}）` : "";
      return {
        traceCode: `github_http_${status}`,
        invalidate:
          (status >= 300 && status < 400) ||
          [401, 404, 410].includes(status) ||
          (status === 403 && !limited),
        error:
          limited && (status === 403 || status === 429)
            ? `GitHub API 配额已用完${resetTime}。`
            : `GitHub 无法读取 PR（HTTP ${status}）。`,
      };
    }
    const metadata: unknown = await response.json();
    if (
      typeof metadata !== "object" ||
      metadata === null ||
      !("base" in metadata) ||
      !isRepositoryRef(metadata.base) ||
      !("head" in metadata) ||
      !isRepositoryRef(metadata.head)
    )
      return {
        invalidate: true,
        traceCode: "github_repository_mismatch",
        error: "无法核验 PR 的基础仓库与来源仓库。",
      };
    const base = metadata.base.repo;
    const head = metadata.head.repo;
    if (base.private || head.private)
      return {
        invalidate: true,
        traceCode: "github_visibility",
        error: "只支持公开 PR，且基础仓库和来源仓库均须公开。",
      };
    if (
      base.full_name.toLowerCase() !== repository ||
      !/^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/.test(head.full_name)
    )
      return {
        invalidate: true,
        traceCode: "github_repository_mismatch",
        error: "无法核验 PR 的基础仓库与来源仓库。",
      };
    return {
      repositories: [repository, head.full_name],
      base: metadata.base.sha,
      head: metadata.head.sha,
    };
  } catch {
    return signal.aborted
      ? { error: "读取 PR 已取消。" }
      : {
          traceCode: "github_unreadable_metadata",
          error: `GitHub 返回了 HTTP ${response.status}，但未能读取完整的 PR 元数据。`,
        };
  }
}
