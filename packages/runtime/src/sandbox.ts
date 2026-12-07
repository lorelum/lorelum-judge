export interface SandboxRunRequest {
  root: string;
  /** Commands require explicit authorization to read the whole private copy. */
  readPaths: readonly ["."];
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
