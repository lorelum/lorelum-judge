import type { SourceSnapshot } from "@lorelum/judge-protocol";

export const SAVED_PULL_UNVERIFIED = "saved_pull_unverified";

/** Only a plain PR selector, not a specific discussion, subpage, or arbitrary GitHub URL. */
export function canonicalGithubPullUrl(url: string): string | undefined {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(url);
  if (!match || [match[1], match[2]].some((part) => part === "." || part === ".."))
    return undefined;
  return `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`.toLowerCase();
}

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const unusableIssues = new Set([
  "source_changed",
  "verification_unavailable",
  "cancelled",
  SAVED_PULL_UNVERIFIED,
]);

/** Check the PR and pinned sides of a protocol-validated, host-authenticated public source snapshot.
 * This cannot establish that arbitrary caller-supplied JSON came from GitHub or was public.
 */
export function matchesSavedPullSource(source: SourceSnapshot, url: string): boolean {
  const key = canonicalGithubPullUrl(url);
  const [comparison] = source.comparisons;
  if (
    !key ||
    !comparison ||
    source.comparisons.length !== 1 ||
    !source.consistent ||
    comparison.kind !== "pull:merge-base" ||
    canonicalGithubPullUrl(comparison.source) !== key ||
    !objectId.test(comparison.base) ||
    !objectId.test(comparison.head) ||
    !comparison.mergeBase ||
    !objectId.test(comparison.mergeBase) ||
    source.issues.some(({ code, fatal }) => fatal || unusableIssues.has(code))
  )
    return false;
  let hasTarget = false;
  for (const item of source.items) {
    if (item.provenance !== "github" || !/^sha256:[a-f0-9]{64}$/.test(item.contentIdentity))
      return false;
    if (item.side === "current") {
      if (!/^github-content:[a-f0-9]{64}$/.test(item.version)) return false;
      const [path, fragment] = item.path.split("#", 2);
      if (path?.toLowerCase() === key) {
        if (item.role !== (fragment ? "opinion" : "context")) return false;
      } else if (
        !path ||
        !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*$/i.test(path) ||
        item.role !== (fragment ? "opinion" : "requirement")
      )
        return false;
    } else {
      if (
        item.version !== (item.side === "old" ? comparison.mergeBase : comparison.head) ||
        (item.role !== "target" && item.role !== "context")
      )
        return false;
      if (item.role === "target") hasTarget = true;
    }
  }
  return hasTarget;
}
