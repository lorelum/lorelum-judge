/** Acquisition order only. Lower-ranked paths remain in the pinned tree inventory. */
export function githubComparisonPriority(path: string): number {
  if (
    /(?:^|\/)(?:__snapshots__|__generated__|migrations\/[^/]+\/meta)\//i.test(path) ||
    /(?:^|\/)(?:package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum)$/i.test(
      path,
    )
  )
    return 2;
  if (
    /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kts?|cs|swift|c(?:pp|xx|c)?|h(?:pp|xx)?|sql|sh|php|scala|vue|svelte)$/i.test(
      path,
    ) &&
    !/(?:^|\/)(?:__tests__|tests?|specs?|docs|fixtures?)\/|\.(?:test|spec)\.[^.]+$/i.test(path) &&
    !/(?:^|\/)test_[^/]+\.py$|_test\.go$/i.test(path)
  )
    return 0;
  return 1;
}
