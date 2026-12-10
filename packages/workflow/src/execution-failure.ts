/** Safe workflow classifications, independent of upstream diagnostic text and Judge decisions. */
export type ImplementationReasonCode =
  | "authorization_denied"
  | "expired"
  | "cancelled_or_revoked"
  | "budget_or_timeout"
  | "precondition_changed"
  | "verification_unavailable"
  | "error_or_unavailable";

export class ExecutionFailure extends Error {
  constructor(
    readonly reasonCode: ImplementationReasonCode,
    message: string,
  ) {
    super(message);
  }
}

export function failureCode(error: unknown, signal: AbortSignal): ImplementationReasonCode {
  if (signal.aborted) {
    return signal.reason instanceof ExecutionFailure
      ? signal.reason.reasonCode
      : "cancelled_or_revoked";
  }
  return error instanceof ExecutionFailure ? error.reasonCode : "error_or_unavailable";
}
