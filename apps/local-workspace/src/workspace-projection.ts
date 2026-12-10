import type { CodeEvaluationReport } from "@lorelum/judge-protocol";
import type { ModelRequest } from "@lorelum/judge-runtime";
import { WorkspaceRejection, type WorkspaceState } from "./workspace-contract.js";

export function checkedBearerKey(raw: string): string {
  const key = raw.trim();
  // Accept HTTP padding, never controls or a credential the transport would silently change.
  if (/[^\t -~]/.test(raw) || !/^[!-~]+$/.test(key))
    throw new WorkspaceRejection("Invalid bearer credential");
  return key;
}

function secretForms(secret: string, limit: number): string[] {
  const forms = [secret];
  let previous = secret;
  while (previous.length <= limit) {
    const encoded = JSON.stringify(previous).slice(1, -1);
    if (encoded === previous || encoded.length > limit) break;
    forms.push(encoded);
    previous = encoded;
  }
  return forms.reverse();
}

function decodesToSecret(value: string, secret: string): boolean {
  for (;;) {
    if (value.includes(secret)) return true;
    if (!value.includes("\\")) return false;
    const decoded = value
      .replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      )
      .replace(/\\\\/g, "\\");
    if (decoded === value) return false;
    value = decoded;
  }
}

export function containsSecret(value: unknown, secret: string, includeKeys = false): boolean {
  if (typeof value === "string") {
    if (decodesToSecret(value, secret)) return true;
    return (
      value.includes("\\") && secretForms(secret, value.length).some((form) => value.includes(form))
    );
  }
  if (Array.isArray(value)) return value.some((item) => containsSecret(item, secret, includeKeys));
  if (value && typeof value === "object")
    return Object.entries(value).some(
      ([key, item]) =>
        (includeKeys && containsSecret(key, secret)) || containsSecret(item, secret, includeKeys),
    );
  return false;
}

/** Tool arguments and schemas are JSON dictionaries. Their keys can carry content,
 * unlike the fixed fields of the enclosing runtime message. */
export function refuseCredentialDisclosure(
  request: ModelRequest,
  secrets: ReadonlySet<string>,
): void {
  for (const secret of secrets) {
    if (
      containsSecret(request.messages, secret) ||
      request.messages.some((message) =>
        message.toolCalls?.some((call) => containsSecret(call.arguments, secret, true)),
      ) ||
      request.tools.some(
        (tool) =>
          containsSecret(tool.name, secret) ||
          containsSecret(tool.description, secret) ||
          containsSecret(tool.inputSchema, secret, true),
      )
    )
      throw new WorkspaceRejection(
        "Credential disclosure refused",
        "credential_disclosure_refused",
      );
  }
}

/** Make a text projector for this response, including a rejected prospective credential if present. */
export function secretMask(secrets: ReadonlySet<string>): (value: string) => string {
  const marker = [...secrets].some((key) => containsSecret("[redacted]", key)) ? "" : "[redacted]";
  return (value) => {
    let changed = false;
    for (const key of secrets) {
      // Ordinary bearer tokens have just one spelling. Avoid allocating JSON representations
      // for each string in a (potentially large) source report.
      if (!value.includes("\\")) {
        if (value.includes(key)) {
          value = value.replaceAll(key, marker);
          changed = true;
        }
        continue;
      }
      for (const form of secretForms(key, value.length)) {
        if (value.includes(form)) {
          value = value.replaceAll(form, marker);
          changed = true;
        }
      }
      if (decodesToSecret(value, key)) return marker;
    }
    // Replacement must not reconstruct a previously checked secret across a join.
    if (changed) for (const key of secrets) if (containsSecret(value, key)) return marker;
    return value;
  };
}

/** The router supplies only serializable views, not capabilities. Clone once, including shared
 * review/progress records. Field names belong to those views; only keys in opaque JSON or
 * dictionaries come from the user/model and need masking alongside their values. */
export function projectWorkspaceState(
  view: WorkspaceState,
  secrets: ReadonlySet<string>,
): WorkspaceState {
  const state = structuredClone(view);
  if (!secrets.size) return state;
  const opaque = new WeakSet<object>();
  const mark = (value: unknown) => {
    if (value !== null && typeof value === "object") opaque.add(value);
  };
  const markEvaluation = (report: CodeEvaluationReport | null | undefined) => {
    const execution = report?.execution;
    if (!execution) return;
    mark(execution.shownLines);
    for (const attempt of execution.attempts) mark(attempt.rawResult);
  };
  markEvaluation(state.evaluation.report);
  for (const turn of state.reviewTurns) markEvaluation(turn.evaluation?.report);
  const verification = state.execution.verification?.review;
  mark(verification?.input.definition);
  mark(verification?.gate?.policy);
  mark(verification?.gate?.calibration);
  for (const message of state.executionDisclosure?.request.messages ?? []) {
    for (const call of message.toolCalls ?? []) mark(call.arguments);
  }
  const mask = secretMask(secrets);
  const seen = new WeakSet<object>();
  function visit(value: unknown, dynamic = false): void {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    dynamic ||= opaque.has(value);
    for (const [key, child] of Object.entries(value)) {
      const safeKey = dynamic && !Array.isArray(value) ? mask(key) : key;
      const safeValue = typeof child === "string" ? mask(child) : child;
      if (safeKey !== key) {
        Reflect.deleteProperty(value, key);
        Object.defineProperty(value, safeKey, {
          value: safeValue,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else if (safeValue !== child) Reflect.set(value, key, safeValue);
      visit(safeValue, dynamic);
    }
  }
  visit(state);
  return state;
}
