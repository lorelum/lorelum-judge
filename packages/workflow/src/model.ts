import { snapshot } from "@lorelum/judge-protocol";
import type { ModelPort, ModelRequest, ModelResponse } from "@lorelum/judge-runtime";
import { type PlanningResult, responseError } from "./planning-types.js";

export async function callModel(
  model: ModelPort,
  request: ModelRequest,
): Promise<PlanningResult<ModelResponse>> {
  try {
    return { ok: true, value: await model.generate(request) };
  } catch (error) {
    return { ok: false, error: { kind: "model", error } };
  }
}

export function readProposal(response: ModelResponse): PlanningResult<unknown> {
  try {
    const envelope = snapshot(response);
    if (typeof envelope !== "object" || envelope === null || !("kind" in envelope)) {
      return responseError("Model returned an invalid response envelope");
    }
    switch (envelope.kind) {
      case "structured":
        if ("value" in envelope) return { ok: true, value: envelope.value };
        break;
      case "message":
        if ("content" in envelope && typeof envelope.content === "string") {
          return { ok: true, value: JSON.parse(envelope.content) as unknown };
        }
        break;
      case "tool_calls":
        return responseError("Model requested tools in a tool-free planning request");
    }
    return responseError("Model returned an invalid response envelope");
  } catch {
    return responseError("Model response could not be read as a JSON plan");
  }
}
