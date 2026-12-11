import { expect, test } from "bun:test";
import { observationText } from "../src/reading-observation-brief.js";
import { readObservations } from "../src/reading-observations.js";

test("legacy observations stay qualified without inferring their origin from their text", () => {
  const legacy = "需要作者决定：Which path owns recovery?";
  const reading = readObservations(
    [
      { text: legacy, kind: "question", citations: [] },
      { origin: "problem", text: "Unlocated claim", kind: "finding", citations: [] },
      { text: "The fallback depends on p2. It is safe to ship.", citations: [] },
      { text: "p20 remains open.", citations: [] },
    ],
    [{ code: "report_mismatch", path: "$.problems[1].locations", message: "verifier detail" }],
  );
  const body = typeof reading === "string" ? reading : observationText(reading);
  expect(body).toContain(`历史观察（依据待核实）\n• ${legacy}`);
  expect(body).toContain("依据或条件仍待核实\n• Unlocated claim");
  expect(body).toContain("p20 remains open.");
  expect(body).not.toMatch(/p2\.|safe to ship|verifier detail|已定位的问题|\n需要作者决定\n/);
});
