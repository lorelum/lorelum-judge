import {
  type Identity,
  type JsonValue,
  SHA256_IDENTITY,
  snapshotResult,
  type ValidationResult,
  validateGatePolicyV2,
  validateMeasurementDefinitionV2,
  validateWorkflowCheckSpec,
} from "@lorelum/judge-protocol";
import { validatePlanningInputs } from "@lorelum/judge-workflow";

type Guard<T> = (input: unknown) => input is T;
type Fields = Record<string, Guard<unknown>>;
type Checked<F extends Fields> = { [K in keyof F]: F[K] extends Guard<infer T> ? T : never };

const string = (v: unknown): v is string => typeof v === "string";
const text = (v: unknown): v is string => string(v) && !!v.trim();
const integer = (v: unknown): v is number => Number.isSafeInteger(v);
const positiveInteger = (v: unknown): v is number => integer(v) && v > 0;
const finiteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const identity = (v: unknown): v is Identity => string(v) && SHA256_IDENTITY.test(v);
const boolean = (v: unknown): v is boolean => typeof v === "boolean";
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const empty = (v: unknown): v is Record<string, never> => record(v) && !Object.keys(v).length;
function json(v: unknown): v is JsonValue {
  if (v === null || string(v) || boolean(v)) return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(json);
  return record(v) && Object.values(v).every(json);
}
const oneOf =
  <const T extends string | boolean>(...allowed: T[]): Guard<T> =>
  (v): v is T =>
    allowed.some((item) => item === v);
const array =
  <T>(check: Guard<T>): Guard<readonly T[]> =>
  (v): v is readonly T[] =>
    Array.isArray(v) && v.every(check);
const validated =
  <T>(check: (input: unknown) => ValidationResult<T>): Guard<T> =>
  (v): v is T =>
    check(v).ok;

// Keep the historically ignored top-level fields out of the typed API. Strict inner
// records (e.g. chat messages) must not smuggle additional material into a disclosure.
function fields<R extends Fields, O extends Fields = Record<never, never>>(
  required: R,
  optional?: O,
  exact = false,
): Guard<Checked<R> & Partial<Checked<O>>> {
  const requiredEntries = Object.entries(required);
  const optionalEntries = Object.entries(optional ?? {});
  return (v): v is Checked<R> & Partial<Checked<O>> =>
    record(v) &&
    requiredEntries.every(([key, check]) => Object.hasOwn(v, key) && check(v[key])) &&
    optionalEntries.every(([key, check]) => !Object.hasOwn(v, key) || check(v[key])) &&
    (!exact ||
      Object.keys(v).every(
        (key) => Object.hasOwn(required, key) || (optional && Object.hasOwn(optional, key)),
      ));
}

const ref = fields({ identity: text });
const approval = fields({ identity: text, requestId: text });
const dismissal = fields({ identity: text }, { requestId: text });
const revision = fields({ identity, revision: integer });
const message = fields({ role: oneOf("user", "assistant"), content: text }, undefined, true);
const messages = array(message);
const snippet = fields({ kind: oneOf("snippet"), text }, undefined, true);
const target = (v: unknown): v is string | { kind: "snippet"; text: string } =>
  string(v) || snippet(v);
const paths = array(string);
const planningSource = { paths, workspaceIdentity: text };
const commandFields = { executable: text, args: paths, cwd: text };
const permission = fields(
  {
    planIdentity: identity,
    planRevision: integer,
    workspaceIdentity: text,
    readPaths: paths,
    commandReadPaths: paths,
    writePaths: paths,
    writablePaths: paths,
    commands: array(fields(commandFields, undefined, true)),
    disclosures: array(oneOf("plan", "file-content", "command-output", "review")),
    modelRecipient: text,
    limits: fields(
      {
        totalTimeMs: integer,
        commandTimeMs: integer,
        modelCalls: integer,
        actions: integer,
        commands: integer,
        outputBytes: integer,
      },
      undefined,
      true,
    ),
    expiresAt: integer,
    isolation: oneOf("bubblewrap-no-network"),
  },
  { verificationIdentity: identity },
  true,
);
// Method equality, review/gate validity and resource limits remain domain decisions.
// Only JSON is accepted; ports and the actual method are supplied by the host.
const review = fields(
  {},
  {
    input: fields(
      {},
      {
        id: text,
        definition: validated(validateMeasurementDefinitionV2),
        method: fields(
          {
            kind: oneOf("llm"),
            provider: fields({ protocol: text, adapterVersion: text }, undefined, true),
            endpointIdentity: text,
            model: fields({ provider: text, name: text }, { version: text }, true),
          },
          {
            decoding: fields(
              {},
              {
                temperature: finiteNumber,
                topP: finiteNumber,
                maxTokens: integer,
                seed: integer,
              },
              true,
            ),
          },
          true,
        ),
        repetitions: positiveInteger,
        timeoutMs: positiveInteger,
      },
      true,
    ),
    gate: fields(
      { id: text, taskClass: text, evidenceShape: text, policy: validated(validateGatePolicyV2) },
      { calibration: json, locale: oneOf("zh-CN", "en-US") },
      true,
    ),
  },
  true,
);
const verification = fields(
  { checks: array(validated(validateWorkflowCheckSpec)) },
  { review },
  true,
);

type ActionDefinition<K extends string, P> = {
  name: K;
  decode(payload: unknown): { action: K; payload: P } | null;
};
function action<const K extends string, P>(name: K, check: Guard<P>): ActionDefinition<K, P> {
  return {
    name,
    decode: (payload: unknown) => (check(payload) ? { action: name, payload } : null),
  };
}

// Each entry defines both its wire decoder and its client/handler payload type.
const actions = [
  action(
    "workspace.discover",
    fields({ root: string, exclusions: array(fields({ path: string, reason: text })) }),
  ),
  action(
    "model.offline",
    fields({ targetPath: string, replacement: string, checkDescription: text }),
  ),
  action("model.configure", fields({ endpoint: text, model: text, apiKey: string })),
  action("model.configured", empty),
  action("model.reviewTest", fields({ selectionId: text }, undefined, true)),
  action("chat.preview", fields({ messages })),
  action("chat.authorize", approval),
  action("chat.generate", approval),
  action(
    "chat.send",
    fields({ selectionId: text, messages }, { turnId: text, includeRetainedContext: boolean }),
  ),
  action("chat.dismissPreview", dismissal),
  action("chat.cancel", ref),
  action(
    "evaluation.start",
    fields(
      { selectionId: text, target },
      {
        turnId: text,
        userText: text,
        request: text,
        includeSuggestions: oneOf(true),
        reviewMode: oneOf("fast", "standard"),
      },
    ),
  ),
  action("evaluation.retry", fields({ turnId: text }, undefined, true)),
  action(
    "suggestions.start",
    fields({ selectionId: text, evaluationIdentity: text }, { turnId: text, userText: text }),
  ),
  action("evaluation.cancel", ref),
  action("suggestions.cancel", ref),
  action("review.cancel", ref),
  action(
    "planning.create",
    fields({ id: text, inputs: validated(validatePlanningInputs) }, planningSource),
  ),
  action(
    "planning.fromEvaluation",
    fields(
      { id: text, text, evaluationId: text, sourceIdentity: text },
      { ...planningSource, materials: text, conversation: text },
    ),
  ),
  action(
    "planning.fromPullRequest",
    fields({ id: text, text, url: text }, { ...planningSource, materials: text }),
  ),
  action(
    "planning.preview",
    fields(
      { identity: text },
      {
        revision: integer,
        instructions: string,
        resolution: fields({
          planId: text,
          revision: integer,
          planIdentity: identity,
          conflictIds: paths,
        }),
      },
    ),
  ),
  action("planning.dismissPreview", dismissal),
  action("planning.authorize", approval),
  action("planning.generate", approval),
  action("planning.stop", ref),
  action("planning.confirm", revision),
  action("planning.reject", revision),
  action("execution.propose", fields({ permission, verification }, { replaces: text })),
  action("execution.authorize", fields({ identity: text, decisionRef: text })),
  action("execution.run", ref),
  action("execution.cancel", ref),
  action("execution.disclosure.allow", ref),
  action("execution.disclosure.deny", ref),
  action("report.reveal", fields({ identity: text, allowFullCandidateDiff: oneOf(true) })),
];

type PayloadOf<A> = A extends ActionDefinition<string, infer P> ? P : never;
export type ActionPayloads = { [A in (typeof actions)[number] as A["name"]]: PayloadOf<A> };
export type WorkspaceAction = keyof ActionPayloads;
export type WorkspaceCommand = {
  [K in WorkspaceAction]: { action: K; payload: ActionPayloads[K] };
}[WorkspaceAction];

const decoders = new Map<string, (payload: unknown) => WorkspaceCommand | null>(
  actions.map(({ name, decode }) => [name, decode]),
);
export function decodeWorkspaceCommand(name: string, payload: unknown): WorkspaceCommand | null {
  const decode = decoders.get(name);
  if (!decode) return null;
  const data = snapshotResult(payload);
  return data.ok && json(data.value) ? decode(data.value) : null;
}
