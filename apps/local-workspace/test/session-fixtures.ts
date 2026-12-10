import { createHash } from "node:crypto";
import type { SessionRouter } from "../src/session.js";
import {
  type ActionPayloads,
  decodeWorkspaceCommand,
  type WorkspaceAction,
} from "../src/workspace-actions.js";
import type { ActionResult, WorkspaceState } from "../src/workspace-contract.js";

export function call<K extends WorkspaceAction>(
  session: SessionRouter,
  action: K,
  payload: ActionPayloads[K],
): Promise<ActionResult> {
  const command = required(decodeWorkspaceCommand(action, payload), `valid ${action} fixture`);
  return session.execute(command);
}

export function success(result: ActionResult): WorkspaceState {
  if (!result.ok) throw new Error(result.error.message);
  return result.state;
}

export function required<T>(value: T | null | undefined, field: string): T {
  if (value == null) throw new Error(`Expected ${field} in workspace state`);
  return value;
}

export function selectedModel(state: WorkspaceState) {
  if (state.model?.mode !== "configured") throw new Error("Expected a configured model");
  return state.model;
}

export function nextState(
  session: SessionRouter,
  predicate: (state: WorkspaceState) => boolean,
): Promise<WorkspaceState> {
  const current = session.snapshot();
  if (predicate(current)) return Promise.resolve(current);
  const { promise, resolve } = Promise.withResolvers<WorkspaceState>();
  const unsubscribe = session.subscribe(() => {
    const state = session.snapshot();
    if (predicate(state)) {
      unsubscribe();
      resolve(state);
    }
  });
  return promise;
}

export function pullRequestRoutes(): Record<string, unknown> {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const merge = "c".repeat(40);
  const repo = { full_name: "up/project", private: false };
  const blob = (content: string) => {
    const bytes = Buffer.from(content);
    return {
      sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
      size: bytes.length,
      encoding: "base64",
      content: bytes.toString("base64"),
    };
  };
  const old = blob("export const value = 0;\n");
  const current = blob("export const value = 1;\n");
  const tree = (item: typeof old) => ({
    tree: [{ path: "a.ts", type: "blob", mode: "100644", sha: item.sha, size: item.size }],
    truncated: false,
  });
  return {
    "/repos/up/project/pulls/3": {
      title: "Change",
      body: "",
      base: { sha: base, repo },
      head: { sha: head, repo },
    },
    [`/repos/up/project/compare/${base}...${head}`]: { merge_base_commit: { sha: merge } },
    [`/repos/up/project/git/trees/${merge}?recursive=1`]: tree(old),
    [`/repos/up/project/git/trees/${head}?recursive=1`]: tree(current),
    [`/repos/up/project/git/blobs/${old.sha}`]: old,
    [`/repos/up/project/git/blobs/${current.sha}`]: current,
    "/repos/up/project/issues/3/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/comments?per_page=100&page=1": [],
  };
}

export const task = {
  schema: "lorelum.judge.task-contract/v1",
  id: "task",
  taskClass: "code",
  text: "Update the note",
} as const;
export const sources = [
  {
    id: "request",
    kind: "user",
    locator: "user",
    version: "1",
    content: task.text,
    status: "available",
  },
] as const;
export const offline = {
  targetPath: "note.txt",
  replacement: "new text",
  checkDescription: "Run the check",
};
export const connectionTestMessages = [
  { role: "user", content: "连接检查：请回复“连接成功”。" },
] as const;
export const approvalFor = (identity: string) => ({ identity, requestId: crypto.randomUUID() });

export function planRef({ identity, revision }: NonNullable<WorkspaceState["plan"]>) {
  return { identity, revision };
}

export async function createPlan(session: SessionRouter, workspaceIdentity?: string) {
  success(await call(session, "model.offline", offline));
  const created = success(
    await call(session, "planning.create", {
      id: "plan",
      inputs: { task, sources },
      ...(workspaceIdentity ? { workspaceIdentity, paths: [offline.targetPath] } : {}),
    }),
  );
  const preview = success(
    await call(session, "planning.preview", {
      identity: required(created.planningSessionIdentity, "planning session identity"),
      instructions: "Keep it focused",
    }),
  );
  const disclosure = required(preview.disclosure, "planning disclosure");
  const approval = approvalFor(disclosure.identity);
  success(await call(session, "planning.authorize", approval));
  return success(await call(session, "planning.generate", approval));
}
