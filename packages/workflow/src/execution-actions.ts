import { readFile } from "node:fs/promises";
import { byteIdentity, type WorkflowPlan } from "@lorelum/judge-protocol";
import { writeAuthorizedFile } from "./controlled-write.js";
import type { ExecutionObservation, ExecutionPermission } from "./execution.js";
import type { ExecutionDispatch } from "./execution-dispatch.js";
import { ExecutionFailure } from "./execution-failure.js";
import { checkedPath } from "./execution-paths.js";

export async function runActions(
  root: string,
  plan: WorkflowPlan,
  permission: ExecutionPermission,
  runId: string,
  dispatch: ExecutionDispatch,
  observations: ExecutionObservation[],
) {
  const { budget } = dispatch;
  const { guard, signal } = budget;
  for (;;) {
    const prompt = JSON.stringify({
      plan,
      observations,
      instruction:
        "Return JSON action: {type:'read',path}, {type:'write',path,expectedIdentity,content}, {type:'command',index}, or {type:'done'}. Writes require the sha256 identity of the old bytes, or null for a new file. Commands are selected only by index from the host-approved list.",
      commands: permission.commands,
    });
    const response = await dispatch.model({
      runId,
      stepIndex: budget.usage.modelCalls,
      signal,
      tools: [],
      messages: [{ role: "user", content: prompt }],
    });
    guard();
    const raw =
      response.kind === "structured"
        ? JSON.stringify(response.value)
        : response.kind === "message"
          ? response.content
          : "";
    budget.charge("outputBytes", Buffer.byteLength(raw));
    const action: unknown = JSON.parse(raw);
    if (!action || typeof action !== "object" || Array.isArray(action))
      throw new Error("Invalid action");
    budget.charge("actions", 1);
    const item = action as Record<string, unknown>;
    if (item.type === "done") return;
    dispatch.proposeAction(item);
    if (item.type === "read") {
      if (
        typeof item.path !== "string" ||
        !permission.readPaths.includes(item.path) ||
        !permission.disclosures.includes("file-content")
      )
        throw new ExecutionFailure("authorization_denied", "Read or disclosure not authorized");
      dispatch.allowAction();
      const resolving = checkedPath(root, item.path, false);
      dispatch.startAction();
      const file = await resolving;
      guard();
      const data = await readFile(file);
      guard();
      observations.push({
        type: "read",
        path: item.path,
        identity: byteIdentity(data),
        content: new TextDecoder("utf-8", { fatal: true }).decode(data),
      });
      dispatch.finishAction("completed");
    } else if (item.type === "write") {
      if (
        typeof item.path !== "string" ||
        !permission.writePaths.includes(item.path) ||
        typeof item.content !== "string" ||
        !(typeof item.expectedIdentity === "string" || item.expectedIdentity === null)
      )
        throw new ExecutionFailure("authorization_denied", "Write not authorized");
      dispatch.allowAction();
      const path = item.path;
      const resolving = checkedPath(root, path, true);
      dispatch.startAction();
      const file = await resolving;
      const content = Buffer.from(item.content, "utf8");
      await writeAuthorizedFile({
        target: file,
        expectedIdentity: item.expectedIdentity,
        content,
        guard,
        signal: budget.signal,
        resolveTarget: () => checkedPath(root, path, true),
      });
      guard();
      observations.push({ type: "write", path: item.path, identity: byteIdentity(content) });
      dispatch.finishAction("completed");
    } else if (item.type === "command") {
      if (
        typeof item.index !== "number" ||
        !Number.isSafeInteger(item.index) ||
        !permission.disclosures.includes("command-output")
      )
        throw new ExecutionFailure("authorization_denied", "Command or disclosure not authorized");
      const command = permission.commands[item.index];
      if (!command) throw new ExecutionFailure("authorization_denied", "Command not authorized");
      budget.checkCommandBudget(budget.remainingOutput);
      dispatch.allowAction();
      const result = await budget.runCommand(
        {
          ...command,
          root,
          writablePaths: permission.writablePaths,
          timeoutMs: permission.limits.commandTimeMs,
          maxOutputBytes: budget.remainingOutput,
          signal,
        },
        () => dispatch.startAction(),
      );
      observations.push({ type: "command", index: item.index, ...result });
      dispatch.finishAction(
        result.status === "exited"
          ? result.exitCode === 0
            ? "completed"
            : "failed"
          : result.status,
      );
      guard();
      if (result.status !== "exited" || result.exitCode !== 0)
        throw new ExecutionFailure(
          result.status === "truncated" ? "budget_or_timeout" : "error_or_unavailable",
          `Command ${result.status === "exited" ? `exited with code ${result.exitCode}` : result.status}`,
        );
    } else throw new ExecutionFailure("authorization_denied", "Unsupported model action");
  }
}
