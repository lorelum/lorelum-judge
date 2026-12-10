import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRouter } from "../src/session.js";
import { approvalFor, call, offline, required, sources, task } from "./session-fixtures.js";

test("binds selected planning paths to the discovered workspace and rejects excluded paths", async () => {
  if (process.platform !== "linux") return;
  const root = await mkdtemp(join(tmpdir(), "planning-paths-"));
  const session = new SessionRouter();
  const included = "note ";
  const excluded = "note";
  try {
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    await writeFile(join(root, included), "public");
    await writeFile(join(root, excluded), "excluded");
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["add", included], { cwd: root });
    execFileSync("git", ["commit", "-m", "base"], { cwd: root, stdio: "ignore" });
    expect(
      (
        await call(session, "workspace.discover", {
          root,
          exclusions: [{ path: excluded, reason: "private" }],
        })
      ).ok,
    ).toBe(true);
    await call(session, "model.offline", offline);
    const workspace = required(session.snapshot().workspace, "discovered workspace");

    const invalid = await call(session, "planning.create", {
      id: "invalid",
      inputs: { task, sources },
      paths: [excluded],
      workspaceIdentity: workspace.identity,
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.error?.message).toBe("Invalid selected project paths");
    const valid = await call(session, "planning.create", {
      id: "valid",
      inputs: { task, sources },
      paths: [included],
      workspaceIdentity: workspace.identity,
    });
    expect(valid.ok).toBe(true);
    const preview = await call(session, "planning.preview", {
      identity: required(valid.state.planningSessionIdentity, "planning session identity"),
    });
    const selected = preview.state.disclosure!.request.sources.find(
      (source) => source.id === "project-paths",
    )!;
    expect(selected.version).toBe(workspace.identity);
    expect(JSON.parse(selected.content).paths).toEqual([
      {
        path: included,
        contentIdentity: workspace.candidates.find((item) => item.path === included)!
          .contentIdentity,
      },
    ]);
    const wrongWorkspace = await call(session, "planning.create", {
      id: "wrong-workspace",
      inputs: { task, sources },
      paths: [included],
      workspaceIdentity: "stale",
    });
    expect(wrongWorkspace.ok).toBe(false);
    await writeFile(join(root, included), "changed");
    const rediscovered = await call(session, "workspace.discover", {
      root,
      exclusions: [{ path: excluded, reason: "private" }],
    });
    expect(rediscovered.ok).toBe(true);
    expect(rediscovered.state.plan).toBeNull();
    expect(
      (await call(session, "planning.authorize", approvalFor(preview.state.disclosure!.identity)))
        .ok,
    ).toBe(false);
    const staleSelection = await call(session, "planning.create", {
      id: "stale",
      inputs: { task, sources },
      paths: [included],
      workspaceIdentity: workspace.identity,
    });
    expect(staleSelection.ok).toBe(false);
  } finally {
    await call(session, "workspace.discover", { root: "relative", exclusions: [] });
    await rm(root, { recursive: true, force: true });
  }
});

test("only line breaks, not boundary spaces, invalidate a nonempty offline path", async () => {
  const session = new SessionRouter();
  try {
    expect((await call(session, "model.offline", { ...offline, targetPath: " " })).ok).toBe(true);
    for (const separator of ["\r", "\n"]) {
      const invalid = `one${separator}two`;
      for (const [action, payload] of [
        ["workspace.discover", { root: invalid, exclusions: [] }],
        ["model.offline", { ...offline, targetPath: invalid }],
      ] as const)
        expect(await call(session, action, payload)).toMatchObject({
          ok: false,
          error: { message: "Project paths must not contain CR or LF" },
        });
    }
  } finally {
    await session.close();
  }
});

test("Windows drive paths are rejected clearly outside WSL", async () => {
  if (process.platform === "linux" && /microsoft/i.test(release())) return;
  const session = new SessionRouter();
  const result = await call(session, "workspace.discover", {
    root: "C:\\project",
    exclusions: [],
  });
  expect(result.ok).toBe(false);
  expect(result.error?.message).toBe("Windows paths require WSL and wslpath");
  expect(session.snapshot().workspace).toBeNull();
});

test("returns safe discovery diagnostics without creating a fake workspace", async () => {
  const session = new SessionRouter();
  const result = await call(session, "workspace.discover", { root: "relative", exclusions: [] });
  expect(result.ok).toBe(false);
  expect(result.error?.message).toBe("Project root must be absolute");
  expect(session.snapshot().workspace).toBeNull();
});
