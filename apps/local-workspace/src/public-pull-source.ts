import { canonicalGithubPullUrl, matchesSavedPullSource } from "@lorelum/judge";
import type { CodeEvaluationReport, SourceSnapshot } from "@lorelum/judge-protocol";

export interface SavedPublicPull {
  key: string;
  base: string;
  head: string;
  snapshot: SourceSnapshot;
}

export function retainsVerifiedSource(report: CodeEvaluationReport): boolean {
  return (
    report.status !== "cancelled" &&
    (report.plan !== undefined || report.preparation.length > 0) &&
    !report.issues.some(
      ({ code }) =>
        code === "source_changed" ||
        code === "timeout" ||
        code === "verification_unavailable" ||
        code === "saved_pull_unverified",
    )
  );
}

/** Input must be a host-owned snapshot from a single public GitHub PR collection. */
export function publicPullSource(source: SourceSnapshot, url: string): SavedPublicPull | undefined {
  const key = canonicalGithubPullUrl(url);
  if (!key) return undefined;
  // Only the evaluator's synthetic references can be removed without mixing inventories
  // from multiple collectors. These references never contribute discovered/omitted paths.
  if (
    source.items.some(
      (item) =>
        item.provenance !== "github" &&
        !(item.provenance === "provided" && /^(?:explicit|opinion|previous):/.test(item.id)),
    )
  )
    return undefined;
  const items = source.items.filter((item) => item.provenance === "github");
  const snapshot = { ...source, items };
  if (!matchesSavedPullSource(snapshot, key)) return undefined;
  // Supplementary-read diagnostics can name a model-proposed path that never existed.
  // Keep the limitation, not that old proposal or an arbitrary diagnostic message.
  const inventory = new Set([...source.discovered, ...source.omitted, url]);
  snapshot.issues = source.issues.map(({ code, source: path }) => ({
    code,
    message: `GitHub source: ${code}`,
    ...(path !== undefined && inventory.has(path) ? { source: path } : {}),
  }));
  const { base, head } = snapshot.comparisons[0]!;
  return { key, base, head, snapshot };
}
