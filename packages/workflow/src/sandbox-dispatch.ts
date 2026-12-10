import type { SandboxPort, SandboxRunRequest, SandboxRunResult } from "@lorelum/judge-runtime";

export type SandboxDispatch = (
  request: SandboxRunRequest,
  onDispatched?: () => void,
) => Promise<SandboxRunResult>;

/** Notify only after invoking the actual port, including when it throws synchronously. */
export function sandboxDispatch(port: SandboxPort): SandboxDispatch {
  return (request, onDispatched) => {
    try {
      return port.run(request);
    } finally {
      onDispatched?.();
    }
  };
}
