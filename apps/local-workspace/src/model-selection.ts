import { randomUUID } from "node:crypto";
import {
  type ConfiguredSelection,
  type Emit,
  type HostModel,
  type ModelSelection,
  pathText,
} from "./controller-context.js";
import type { ObservedModelPort } from "./model.js";
import { createConfiguredModel, createOfflineModel } from "./model.js";
import type { WorkspaceCommand } from "./workspace-actions.js";
import {
  type ActionResult,
  WorkspaceRejection,
  type WorkspaceState,
} from "./workspace-contract.js";
import {
  checkedBearerKey,
  containsSecret,
  refuseCredentialDisclosure,
} from "./workspace-projection.js";

type ModelCommand = Extract<WorkspaceCommand, { action: `model.${string}` }>;
interface ModelDependencies {
  readonly secrets: ReadonlySet<string>;
  rememberCredential(raw: string, normalized: string): void;
  reset(): void;
  startReviewTest(selection: ConfiguredSelection): void;
  emit: Emit;
  rejected(error: unknown, candidate: string): ActionResult;
}

// Check each URL spelling, not just the final decoded one: a key can itself contain '%41'.
function checkRecipient(recipient: string, check: (value: string) => void): void {
  for (;;) {
    check(recipient);
    const decoded = recipient.replace(/(?:%[0-9a-f]{2})+/gi, (part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        );
      }
    });
    if (decoded === recipient) return;
    recipient = decoded;
  }
}

export class ModelSelectionController {
  #hostModel: HostModel | undefined;
  #current: ModelSelection | undefined;

  constructor(
    private readonly deps: ModelDependencies,
    configuredModel?: HostModel,
  ) {
    this.#hostModel = configuredModel && structuredClone(configuredModel);
    const key = this.#hostModel?.apiKey;
    if (key) deps.rememberCredential(key, checkedBearerKey(key));
  }

  get current(): ModelSelection | undefined {
    return this.#current;
  }

  requireModel(): ModelSelection {
    if (!this.#current) throw new WorkspaceRejection("Select a model first");
    return this.#current;
  }

  requireConfiguredSelection(selectionId: string): ConfiguredSelection {
    const model = this.requireModel();
    if (model.mode !== "configured") throw new WorkspaceRejection("Configured model is required");
    if (model.selectionId !== selectionId)
      throw new WorkspaceRejection("Model selection does not match");
    return model;
  }

  view(): WorkspaceState["model"] {
    const model = this.#current;
    if (!model) return null;
    return model.mode === "configured"
      ? {
          mode: model.mode,
          selectionId: model.selectionId,
          recipient: model.recipient,
          config: model.config,
          fastReviewAvailable: !!model.fastReviewModel,
        }
      : { mode: model.mode, recipient: model.recipient, config: null };
  }

  #configure(host: HostModel): void {
    const raw = host.apiKey;
    const credential = raw === undefined ? undefined : checkedBearerKey(raw);
    const selected = createConfiguredModel({
      endpoint: host.endpoint,
      config: host.config,
      ...(credential === undefined ? {} : { apiKey: credential }),
    });
    const refuse = () => {
      throw new WorkspaceRejection("Model recipient or configuration cannot be safely displayed");
    };
    const check = (value: unknown) => {
      if (credential && containsSecret(value, credential)) refuse();
      for (const key of this.deps.secrets) if (containsSecret(value, key)) refuse();
    };
    checkRecipient(host.endpoint, check);
    if (selected.recipient !== host.endpoint) checkRecipient(selected.recipient, check);
    check(selected.config);
    const guarded = (port: ObservedModelPort): ObservedModelPort => ({
      generate: async (request, observer) => {
        request.signal.throwIfAborted();
        refuseCredentialDisclosure(request, this.deps.secrets);
        return port.generate(request, observer);
      },
    });
    if (raw && credential) this.deps.rememberCredential(raw, credential);
    this.#hostModel = host;
    this.#current = {
      mode: "configured",
      selectionId: randomUUID(),
      endpoint: host.endpoint,
      ...selected,
      model: guarded(selected.model),
      ...(selected.fastReviewModel ? { fastReviewModel: guarded(selected.fastReviewModel) } : {}),
    };
  }

  execute({ action, payload }: ModelCommand): void | ActionResult {
    switch (action) {
      case "model.reviewTest":
        return this.deps.startReviewTest(this.requireConfiguredSelection(payload.selectionId));
      case "model.offline": {
        const targetPath = pathText(payload.targetPath);
        const { replacement, checkDescription } = payload;
        this.#current = {
          mode: "offline",
          recipient: "offline (local deterministic model)",
          model: createOfflineModel({ targetPath, replacement, checkDescription }),
          offline: { targetPath, replacement },
        };
        break;
      }
      case "model.configure":
        try {
          this.#configure({
            endpoint: payload.endpoint,
            ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
            config: { model: payload.model },
          });
        } catch (error) {
          // The rejected key is not a session credential; mask both spellings in this response only.
          return this.deps.rejected(error, payload.apiKey);
        }
        break;
      case "model.configured":
        if (!this.#hostModel)
          throw new WorkspaceRejection("No configured model is available from the host");
        this.#configure(this.#hostModel);
        break;
      default:
        return action satisfies never;
    }
    this.deps.reset();
    this.deps.emit("model", "result", "completed");
  }
}
