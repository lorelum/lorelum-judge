import {
  type EvaluateCodeInput,
  type EvaluateCodeResult,
  type EvaluationPorts,
  evaluateCode,
} from "@lorelum/judge";
import type { CodeEvaluationReport } from "@lorelum/judge-protocol";
import { pullRequestRepositories } from "./github-pull.js";
import {
  publicPullSource,
  retainsVerifiedSource,
  type SavedPublicPull,
} from "./public-pull-source.js";
import type { ReviewActivity } from "./review-activity.js";
import { beginOperation, finishOperation } from "./review-operations.js";
import { prEvidenceBudget } from "./review-profile.js";
import { checkedReport } from "./review-restore.js";
import { type ReviewProgress, type ReviewTurn, WorkspaceRejection } from "./workspace-contract.js";

function observedGitHub(
  progress: ReviewProgress,
  activity: ReviewActivity,
  signal: AbortSignal,
  refuseSecrets: (value: unknown) => void,
): typeof fetch {
  return Object.assign(
    async (url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
      signal.throwIfAborted();
      const request = url instanceof Request ? url : undefined;
      const target = new URL(request?.url ?? String(url));
      // Fork names and file paths can originate in untrusted GitHub responses.
      refuseSecrets(target.href);
      if (target.href.includes("%")) refuseSecrets(decodeURIComponent(target.href));
      const method = options?.method ?? request?.method ?? "GET";
      const query = new URLSearchParams();
      for (const key of ["page", "per_page", "recursive"]) {
        const value = target.searchParams.get(key);
        if (value !== null && /^\d+$/.test(value)) query.set(key, value);
      }
      progress.githubRequests++;
      activity.github();
      progress.githubPending++;
      const operation = beginOperation(
        progress,
        "github",
        `${method} ${target.pathname}${query.size ? `?${query}` : ""}`,
      );
      try {
        const response = await fetch(url, options);
        operation.httpStatus = response.status;
        finishOperation(operation, response.ok ? "completed" : "failed");
        return response;
      } catch (error) {
        finishOperation(operation, signal.aborted ? "cancelled" : "failed");
        throw error;
      } finally {
        progress.githubPending--;
      }
    },
    { preconnect: fetch.preconnect },
  );
}

export class ReviewSourceObserver {
  #savedPull: SavedPublicPull | undefined;

  constructor(
    private readonly refuseSecrets: (value: unknown) => void,
    private readonly githubToken: string | undefined,
  ) {}

  seedPublicPullSource(input: { report: unknown; reportIdentity: string }): void {
    if (this.#savedPull) throw new WorkspaceRejection("Source preload requires a fresh session");
    const report = checkedReport(input);
    const url = report.source.comparisons[0]?.source;
    if (
      !url ||
      !report.plan ||
      !retainsVerifiedSource(report) ||
      !this.#rememberSource(report, url)
    )
      throw new WorkspaceRejection("No verified public pull request source to preload");
  }

  #rememberSource(report: CodeEvaluationReport, target: string): boolean {
    const source = publicPullSource(report.source, target);
    if (!source) return false;
    try {
      this.refuseSecrets(source.snapshot);
    } catch {
      return false;
    }
    this.#savedPull = source;
    return true;
  }

  async evaluate(
    input: EvaluateCodeInput,
    ports: EvaluationPorts & { signal: AbortSignal },
    turn: Pick<ReviewTurn, "progress" | "reviewMode" | "savedPullHead">,
    activity: ReviewActivity,
  ): Promise<EvaluateCodeResult> {
    const { target } = input;
    const { progress, reviewMode } = turn;
    const { signal } = ports;
    const limits = {
      maxContextRounds: 1,
      evidenceBudget:
        typeof target === "string"
          ? prEvidenceBudget[reviewMode]
          : reviewMode === "fast"
            ? 36_000
            : 112_000,
    };
    if (typeof target !== "string") return evaluateCode(input, { ...ports, limits });
    const githubFetch = observedGitHub(progress, activity, signal, this.refuseSecrets);
    const token = this.githubToken;
    const source = await pullRequestRepositories(target, signal, token, githubFetch);
    signal.throwIfAborted();
    const saved = this.#savedPull?.key === target ? this.#savedPull : undefined;
    if (!source.repositories) {
      if (saved && source.invalidate) this.#savedPull = undefined;
      if (source.transportFailure && saved) {
        this.refuseSecrets(saved.snapshot);
        turn.savedPullHead = saved.head;
        return evaluateCode(input, { ...ports, limits, savedPullSource: saved.snapshot });
      }
      if (source.traceCode) activity.trace.failureCode = source.traceCode;
      return {
        ok: false,
        issues: [{ path: "$.target", code: "github_pr_unavailable", message: source.error }],
      };
    }
    if (saved && (saved.base !== source.base || saved.head !== source.head))
      this.#savedPull = undefined;
    const result = await evaluateCode(input, {
      ...ports,
      limits,
      sources: {
        ...(reviewMode === "standard" ? { limits: { maxFiles: 256, maxRequests: 384 } } : {}),
        github: {
          repositories: source.repositories,
          fetch: githubFetch,
          ...(token ? { token } : {}),
        },
      },
    });
    if (!signal.aborted && result.ok) {
      const comparison = result.value.source.comparisons[0];
      const verified = retainsVerifiedSource(result.value);
      if (
        verified &&
        comparison &&
        comparison.base === source.base &&
        comparison.head === source.head
      )
        this.#rememberSource(result.value, target);
      else if (
        saved &&
        (!verified ||
          (comparison && (comparison.base !== saved.base || comparison.head !== saved.head)))
      )
        this.#savedPull = undefined;
    }
    return result;
  }
}
