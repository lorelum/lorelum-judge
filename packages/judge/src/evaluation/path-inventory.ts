/** A path list for selecting reads, not a second copy of acquisition diagnostics. */
export function pathInventory(paths: readonly string[], budget = Infinity) {
  const discoveredByPathPrefix: Record<string, string[]> = Object.create(null);
  let listed = 0;
  for (const path of paths) {
    const split = path.lastIndexOf("/") + 1;
    const prefix = path.slice(0, split);
    const name = path.slice(split);
    if (Number.isFinite(budget)) {
      const cost =
        JSON.stringify(name).length +
        1 +
        (discoveredByPathPrefix[prefix] ? 0 : JSON.stringify(prefix).length + 4);
      if (cost > budget) continue;
      budget -= cost;
    }
    discoveredByPathPrefix[prefix] ??= [];
    discoveredByPathPrefix[prefix].push(name);
    listed++;
  }
  return { discoveredByPathPrefix, unlistedPaths: paths.length - listed };
}
