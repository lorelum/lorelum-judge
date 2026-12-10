import { Button } from "@lorelum/lumen-ui/components/button";
import { Card } from "@lorelum/lumen-ui/components/card";
import { Input } from "@lorelum/lumen-ui/components/input";
import { Textarea } from "@lorelum/lumen-ui/components/textarea";
import { type Ref, useEffect, useImperativeHandle, useState } from "react";
import { DisclosureView, pretty } from "./disclosure-view.js";
import type { ActionPayloads } from "./workspace-actions.js";
import type { WorkspaceConnectionView } from "./workspace-connection.js";
import { formLines, WorkspaceInventory } from "./workspace-inventory.js";

const disclosureFields = [
  ["plan", "计划"],
  ["file-content", "文件内容"],
  ["command-output", "命令输出"],
  ["review", "评审资料"],
] as const;

const defaultDraft = {
  readPaths: "",
  writePaths: "",
  writablePaths: "",
  executable: "",
  args: "",
  cwd: ".",
  seconds: "120",
  commandSeconds: "60",
  maxCalls: "12",
  maxActions: "12",
  maxCommands: "4",
  maxOutput: "100000",
  plan: false,
  "file-content": false,
  "command-output": false,
  review: false,
};
type PermissionDraft = typeof defaultDraft;
const draftKeys = Object.keys(defaultDraft) as (keyof PermissionDraft)[];
const unchecked = { files: false, commands: false, disclosure: false, limits: false };

export interface ExecutionFormHandle {
  clearProjectPaths(): void;
  selectOfflineTarget(path: string): void;
}

export function ExecutionPermissions({
  connection,
  visible,
  ref,
}: {
  connection: WorkspaceConnectionView;
  visible: boolean;
  ref: Ref<ExecutionFormHandle>;
}) {
  const { state, action, setError, requestPending, runExecution, executionRequested } = connection;
  const [draft, setDraft] = useState(defaultDraft);
  const {
    readPaths,
    writePaths,
    writablePaths,
    executable,
    args,
    cwd,
    seconds,
    commandSeconds,
    maxCalls,
    maxActions,
    maxCommands,
    maxOutput,
  } = draft;
  function update<K extends keyof PermissionDraft>(key: K, value: PermissionDraft[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  useImperativeHandle(
    ref,
    () => ({
      clearProjectPaths() {
        setDraft((current) => ({ ...current, readPaths: "", writePaths: "", writablePaths: "" }));
      },
      selectOfflineTarget(path) {
        setDraft((current) => ({ ...current, readPaths: path, writePaths: path, args: path }));
      },
    }),
    [],
  );

  const proposal = state?.execution.proposal;
  const proposalIdentity = proposal?.identity;
  const executionStatus = state?.execution.status;
  const [prepared, setPrepared] = useState<{ identity: string; draft: PermissionDraft } | null>(
    null,
  );
  const [review, setReview] = useState<{ identity: string; approvals: typeof unchecked } | null>(
    null,
  );
  if (review && review.identity !== proposalIdentity) setReview(null);
  const approvals = review?.approvals ?? unchecked;
  const ready = Object.values(approvals).every(Boolean);
  const changed =
    !prepared ||
    prepared.identity !== proposalIdentity ||
    (prepared.draft !== draft && draftKeys.some((key) => prepared.draft[key] !== draft[key]));

  // Keep this owner mounted while closed: edits from project/model settings must
  // also invalidate a live proposal, not just its visible approval checkboxes.
  useEffect(() => {
    if (
      !prepared ||
      prepared.identity !== proposalIdentity ||
      !changed ||
      (executionStatus !== "proposed" &&
        executionStatus !== "authorized" &&
        executionStatus !== "running")
    )
      return;
    setPrepared(null);
    setReview(null);
    void action("execution.cancel", { identity: prepared.identity });
  }, [action, prepared, proposalIdentity, executionStatus, changed]);

  const missingDisclosures = [
    ...(!draft.plan ? ["计划"] : []),
    ...(!draft["command-output"] ? ["命令输出"] : []),
    ...(!draft.review ? ["评审资料"] : []),
    ...(state?.model?.mode === "offline" && !draft["file-content"] ? ["文件内容"] : []),
  ];
  async function propose() {
    if (!state?.plan || !state.workspace || !state.model) {
      setError("先选择工作区、模型并确认计划");
      return;
    }
    try {
      const parsed = formLines(args);
      if (!executable) throw new Error("请填写实际要运行的检查程序绝对路径。");
      if (/[\r\n]/.test(executable) || /[\r\n]/.test(cwd)) throw new Error("路径不能包含换行符。");
      const totalTimeMs = Number(seconds) * 1000;
      const commandTimeMs = Number(commandSeconds) * 1000;
      const command = { executable, args: parsed, cwd };
      const permission: ActionPayloads["execution.propose"]["permission"] = {
        planIdentity: state.plan.identity,
        planRevision: state.plan.revision,
        workspaceIdentity: state.workspace.identity,
        readPaths: formLines(readPaths),
        commandReadPaths: ["."],
        writePaths: formLines(writePaths),
        writablePaths: formLines(writablePaths),
        commands: [command],
        disclosures: disclosureFields.filter(([name]) => draft[name]).map(([name]) => name),
        modelRecipient: state.model.recipient,
        limits: {
          totalTimeMs,
          commandTimeMs,
          modelCalls: Number(maxCalls),
          actions: Number(maxActions),
          commands: Number(maxCommands),
          outputBytes: Number(maxOutput),
        },
        expiresAt: Date.now() + totalTimeMs,
        isolation: "bubblewrap-no-network",
      };
      const checks = state.plan.plan.checks.map((check) => ({
        id: check.id,
        version: null,
        environmentIdentity: null,
        ...command,
        readPaths: ["."],
        timeoutMs: commandTimeMs,
        maxOutputBytes: Math.min(8192, Number(maxOutput)),
      }));
      const proposed = await action("execution.propose", {
        permission,
        verification: { checks },
        ...((executionStatus === "proposed" || executionStatus === "authorized") && proposalIdentity
          ? { replaces: proposalIdentity }
          : {}),
      });
      if (proposed?.execution.proposal)
        setPrepared({ identity: proposed.execution.proposal.identity, draft });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法创建提案");
    }
  }
  if (!visible || !state?.workspace || state.disclosure || !state.plan?.eligible) return null;
  return (
    <Card className="section workflow-card">
      <h2>审核执行权限</h2>
      <p className="muted">勾选允许读写的文件。检查命令可读取整个隔离副本。</p>
      <WorkspaceInventory
        candidates={state.workspace.candidates}
        readPaths={readPaths}
        writePaths={writePaths}
        setReadPaths={(paths) => update("readPaths", paths)}
        setWritePaths={(paths) => update("writePaths", paths)}
      />
      <details>
        <summary>手动指定其他相对路径及命令可写子目录</summary>
        <label className="field">
          可读取文件（每行一个）
          <Textarea
            value={readPaths}
            onChange={(event) => update("readPaths", event.target.value)}
          />
        </label>
        <label className="field">
          可写文件（每行一个）
          <Textarea
            value={writePaths}
            onChange={(event) => update("writePaths", event.target.value)}
          />
        </label>
        <label className="field">
          命令可写子目录（每行一个，可留空）
          <Textarea
            value={writablePaths}
            onChange={(event) => update("writablePaths", event.target.value)}
          />
        </label>
      </details>
      <p className="muted">
        请选择真实的检查程序和参数；同一命令将用于计划中的每项独立检查。运行后才会显示实际结果，不代表模型已经执行过检查。
      </p>
      <div className="grid2">
        <label className="field">
          检查程序绝对路径
          <Textarea
            rows={1}
            value={executable}
            onChange={(event) => update("executable", event.target.value)}
          />
        </label>
        <label className="field">
          工作目录
          <Textarea rows={1} value={cwd} onChange={(event) => update("cwd", event.target.value)} />
        </label>
      </div>
      <label className="field">
        命令参数（每行一个参数；不经过 shell）
        <Textarea value={args} onChange={(event) => update("args", event.target.value)} />
      </label>
      <p className="muted">
        资源限制：总计 {seconds} 秒、单命令 {commandSeconds} 秒；最多模型调用 {maxCalls} 次、动作{" "}
        {maxActions} 次、命令 {maxCommands} 次，输出 {maxOutput} 字节。
      </p>
      <details>
        <summary>调整资源限制</summary>
        <div className="grid2">
          <label className="field">
            总时间 / 秒
            <Input
              type="number"
              value={seconds}
              onChange={(event) => update("seconds", event.target.value)}
            />
          </label>
          <label className="field">
            单命令时间 / 秒
            <Input
              type="number"
              value={commandSeconds}
              onChange={(event) => update("commandSeconds", event.target.value)}
            />
          </label>
          <label className="field">
            模型调用次数
            <Input
              type="number"
              value={maxCalls}
              onChange={(event) => update("maxCalls", event.target.value)}
            />
          </label>
          <label className="field">
            动作次数
            <Input
              type="number"
              value={maxActions}
              onChange={(event) => update("maxActions", event.target.value)}
            />
          </label>
          <label className="field">
            命令次数
            <Input
              type="number"
              value={maxCommands}
              onChange={(event) => update("maxCommands", event.target.value)}
            />
          </label>
          <label className="field">
            输出预算 / 字节
            <Input
              type="number"
              value={maxOutput}
              onChange={(event) => update("maxOutput", event.target.value)}
            />
          </label>
        </div>
      </details>
      <p className="muted">
        数据披露项：真实模型可能产生费用；此处不能保证硬费用、内存或文件读写字节上限。不支持联网安装。
      </p>
      {disclosureFields.map(([key, label]) => (
        <label className="check" key={key}>
          <input
            type="checkbox"
            checked={draft[key]}
            onChange={(event) => update(key, event.target.checked)}
          />
          允许向选定模型披露{label}
        </label>
      ))}
      {!!missingDisclosures.length && (
        <p className="notice">生成独立检查提案还需勾选：{missingDisclosures.join("、")}。</p>
      )}
      {state.model?.mode === "configured" && /[^\n]/.test(readPaths) && !draft["file-content"] && (
        <p className="muted">如需模型读取所选文件，请允许披露文件内容。</p>
      )}
      <div className="row">
        <Button
          variant="flat"
          onClick={() => void propose()}
          disabled={
            requestPending ||
            !!missingDisclosures.length ||
            executionStatus === "running" ||
            (executionStatus === "authorized" && executionRequested === proposalIdentity) ||
            (!!prepared &&
              prepared.identity === proposalIdentity &&
              changed &&
              (executionStatus === "proposed" || executionStatus === "authorized"))
          }
        >
          生成待审核提案
        </Button>
      </div>
      {proposal && (
        <>
          {changed && <p className="notice">权限或命令已变化，请重新生成提案并审核。</p>}
          <h3>当前提案与独立检查</h3>
          <p>
            模型可读取：
            <code className="path-literal">{JSON.stringify(proposal.permission.readPaths)}</code>
            ；可修改：
            <code className="path-literal">{JSON.stringify(proposal.permission.writePaths)}</code>。
          </p>
          <p>
            命令可读取：
            <code className="path-literal">
              {JSON.stringify(proposal.permission.commandReadPaths)}
            </code>
            ；可写目录：
            <code className="path-literal">
              {JSON.stringify(proposal.permission.writablePaths)}
            </code>
            。
          </p>
          <p>
            接收方：{proposal.permission.modelRecipient}；允许披露：
            {proposal.permission.disclosures.join("、") || "无"}。
          </p>
          <p>独立检查命令：</p>
          <ul>
            {proposal.permission.commands.map((command) => (
              <li key={JSON.stringify(command)}>
                <code className="path-literal">
                  {JSON.stringify([command.executable, ...command.args])}
                </code>
                （工作目录：
                <code className="path-literal">{JSON.stringify(command.cwd)}</code>）
              </li>
            ))}
          </ul>
          <p>
            授权有效至：{new Date(proposal.permission.expiresAt).toLocaleString()}
            ；资源上限：
          </p>
          <DisclosureView value={proposal.permission.limits} />
          <details>
            <summary>查看原始提案</summary>
            <pre className="data">
              {pretty({
                identity: proposal.identity,
                permission: proposal.permission,
                verification: state?.execution.verification,
              })}
            </pre>
          </details>
          {Object.entries({
            files: "已审核文件读写范围",
            commands: "已审核具体命令与全副本读取",
            disclosure: "已审核接收方和分别列出的资料披露",
            limits: "已审核可实施资源上限、期限及费用风险",
          }).map(([key, label]) => (
            <label className="check" key={key}>
              <input
                type="checkbox"
                checked={approvals[key as keyof typeof approvals]}
                onChange={(event) =>
                  setReview({
                    identity: proposal.identity,
                    approvals: { ...approvals, [key]: event.target.checked },
                  })
                }
              />
              {label}
            </label>
          ))}
          <div className="row">
            <Button
              onClick={() =>
                void action("execution.authorize", {
                  identity: proposal.identity,
                  decisionRef: `local-user-${crypto.randomUUID()}`,
                })
              }
              disabled={requestPending || !ready || changed || executionStatus !== "proposed"}
            >
              分别授权此提案
            </Button>
            <Button
              onClick={() => void runExecution(proposal.identity)}
              disabled={executionStatus !== "authorized" || changed || !!executionRequested}
            >
              开始受控执行
            </Button>
            {state?.execution.status === "authorized" && (
              <Button
                variant="flat"
                color="danger"
                onClick={() => void action("execution.cancel", { identity: proposal.identity })}
              >
                撤销授权
              </Button>
            )}
          </div>
        </>
      )}
    </Card>
  );
}
