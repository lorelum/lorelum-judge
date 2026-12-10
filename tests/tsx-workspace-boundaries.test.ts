import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkWorkspace } from "../scripts/check-layers";

const protocol = "@lorelum/judge-protocol";
const app = "@lorelum/judge-local-workspace";
const internal = `${protocol}/src/internal`;
const relativeInternal = "../../../packages/protocol/src/internal";
const relativeFailure = `${app} -> ${protocol}: relative imports may not cross package boundaries`;
const internalFailure = `${app} -> ${protocol}: application imports must use the package entry`;

const cases: [string, string, string[]][] = [
  ["relative type import", `import type { T } from "${relativeInternal}";`, [relativeFailure]],
  ["internal type import", `import { type T } from "${internal}";`, [internalFailure]],
  ["internal type re-export", `export type { T } from "${internal}";`, [internalFailure]],
  [
    "nested import type",
    `type Props = { value: import("${relativeInternal}").T };`,
    [relativeFailure],
  ],
  ["runtime import in JSX", `<button onClick={() => import("${internal}")}/>;`, [internalFailure]],
  [
    "legal imports, comments, literals and JSX text",
    `import type { T } from "${protocol}";
     export type { Local } from "./helper";
     // import type { Fake } from "${relativeInternal}";
     const text = 'export type { Fake } from "${internal}"';
     export const demo = <p title={text}>import Fake from "${internal}"</p>;`,
    [],
  ],
];

test.each(cases)("checks TSX workspace boundaries: %s", (_name, source, failures) => {
  const root = mkdtempSync(join(tmpdir(), "judge-tsx-layers-"));
  try {
    const appDir = join(root, "apps/local-workspace");
    const protocolDir = join(root, "packages/protocol");
    mkdirSync(join(appDir, "src"), { recursive: true });
    mkdirSync(protocolDir, { recursive: true });
    writeFileSync(join(protocolDir, "package.json"), JSON.stringify({ name: protocol }));
    writeFileSync(
      join(appDir, "package.json"),
      JSON.stringify({ name: app, dependencies: { [protocol]: "file:../../packages/protocol" } }),
    );
    writeFileSync(join(appDir, "src/example.tsx"), source);
    expect(checkWorkspace(root)).toEqual(failures);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
