import { readFile } from "node:fs/promises";
import { byteIdentity, type WorkflowPlan } from "@lorelum/judge-protocol";
import { type ModelRequest, type ModelResponse, withAttemptBoundary } from "@lorelum/judge-runtime";
import { writeAuthorizedFile } from "./controlled-write.js";
import type {
  ExecutionObservation,
  ExecutionPermission,
  ImplementationOptions,
} from "./execution.js";
import type { ExecutionBudget } from "./execution-budget.js";
import type { ExecutionTrace } from "./execution-events.js";
import { checkedPath } from "./execution-paths.js";

export async function runActions(
  root: string,
  plan: WorkflowPlan,
  permission: ExecutionPermission,
  options: ImplementationOptions,
  budget: ExecutionBudget,
  observations: ExecutionObservation[],
  trace?: ExecutionTrace,
) {
  const { guard, signal } = budget;
  for (;;) {
    const prompt = JSON.stringify({
      plan,
      observations,
      instruction:
        "Return JSON action: {type:'read',path}, {type:'write',path,expectedIdentity,content}, {type:'command',index}, or {type:'done'}. Writes require the sha256 identity of the old bytes, or null for a new file. Commands are selected only by index from the host-approved list.",
      commands: permission.commands,
    });
    guard();
    const request: ModelRequest = {
      runId: options.runId,
      stepIndex: budget.usage.modelCalls,
      signal,
      tools: [],
      messages: [{ role: "user", content: prompt }],
    };
    let response: ModelResponse;
    if (trace) response = await trace.model(options.model, request);
    else {
      budget.charge("modelCalls", 1);
      response = await withAttemptBoundary(options.model.generate(request), signal);
    }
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
    trace?.proposeAction(item);
    if (item.type === "read") {
      if (
        typeof item.path !== "string" ||
        !permission.readPaths.includes(item.path) ||
        !permission.disclosures.includes("file-content")
      )
        throw new Error("Read or disclosure not authorized");
      trace?.allowAction();
      const resolving = checkedPath(root, item.path, false);
      trace?.startAction();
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
      trace?.finishAction("completed");
    } else if (item.type === "write") {
      if (
        typeof item.path !== "string" ||
        !permission.writePaths.includes(item.path) ||
        typeof item.content !== "string" ||
        !(typeof item.expectedIdentity === "string" || item.expectedIdentity === null)
      )
        throw new Error("Write not authorized");
      trace?.allowAction();
      const path = item.path;
      const resolving = checkedPath(root, path, true);
      trace?.startAction();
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
      trace?.finishAction("completed");
    } else if (item.type === "command") {
      if (
        typeof item.index !== "number" ||
        !Number.isSafeInteger(item.index) ||
        !permission.disclosures.includes("command-output")
      )
        throw new Error("Command or disclosure not authorized");
      const command = permission.commands[item.index];
      if (!command) throw new Error("Command not authorized");
      if (trace) {
        budget.checkCommandBudget(budget.remainingOutput);
        trace.allowAction();
      }
      const result = await budget.runCommand(
        {
          ...command,
          root,
          writablePaths: permission.writablePaths,
          timeoutMs: permission.limits.commandTimeMs,
          maxOutputBytes: budget.remainingOutput,
          signal,
        },
        trace ? () => trace.startAction() : undefined,
      );
      observations.push({ type: "command", index: item.index, ...result });
      trace?.finishAction(
        result.status === "exited"
          ? result.exitCode === 0
            ? "completed"
            : "failed"
          : result.status,
      );
      guard();
      if (result.status !== "exited" || result.exitCode !== 0)
        throw new Error(
          `Command ${result.status === "exited" ? `exited with code ${result.exitCode}` : result.status}`,
        );
    } else throw new Error("Unsupported model action");
  }
}
