import { parsePullRequestUrl } from "./review-input.js";

function isRepositoryRef(
  value: unknown,
): value is { repo: { full_name: string; private: boolean } } {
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
  try {
    const headers = new Headers({ Accept: "application/vnd.github+json" });
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const response = await request(
      `https://api.github.com/repos/${repository}/pulls/${pull.number}`,
      {
        headers,
        redirect: "error",
        signal,
      },
    );
    if (!response.ok) {
      const status = response.status;
      const reset = response.headers.get("x-ratelimit-reset");
      const limited = response.headers.get("x-ratelimit-remaining") === "0";
      const retryAfter = reset && /^\d{1,10}$/.test(reset) ? Number(reset) * 1000 : 0;
      await response.body?.cancel();
      const resetTime = retryAfter ? `（${new Date(retryAfter).toISOString()}）` : "";
      return {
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
      return { error: "无法核验 PR 的基础仓库与来源仓库。" };
    const base = metadata.base.repo;
    const head = metadata.head.repo;
    if (base.private || head.private)
      return { error: "只支持公开 PR，且基础仓库和来源仓库均须公开。" };
    if (
      base.full_name.toLowerCase() !== repository ||
      !/^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/.test(head.full_name)
    )
      return { error: "无法核验 PR 的基础仓库与来源仓库。" };
    return { repositories: [repository, head.full_name] };
  } catch {
    return { error: "无法连接 GitHub 或读取 PR 元数据。" };
  }
}
