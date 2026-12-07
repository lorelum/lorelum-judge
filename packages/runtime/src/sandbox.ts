export interface SandboxRunRequest {
  /** Private copy the caller has authorized this command to read in full. */
  root: string;
  writablePaths: readonly string[];
  executable: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
}

export type SandboxRunResult =
  | { status: "exited"; exitCode: number; stdout: string; stderr: string }
  | {
      status: "cancelled" | "timed_out" | "truncated";
      exitCode: null;
      stdout: string;
      stderr: string;
    };

export interface SandboxPort {
  run(request: SandboxRunRequest): Promise<SandboxRunResult>;
}
