import { buildCalibration, loadVerifiedCalibration } from "@lorelum/judge";
import { instrumentIdentityV2, measurementDefinitionIdentityV2 } from "@lorelum/judge-protocol";
import type { EvidenceReviewResult } from "../src/evidence-review.js";

export function gatePolicy(
  review: { definition: unknown; instrument: unknown },
  criterionIds: string[] = ["c1"],
) {
  const definitionId = measurementDefinitionIdentityV2(review.definition);
  const instrumentId = instrumentIdentityV2(review.instrument);
  if (!definitionId.ok || !instrumentId.ok) throw new Error("identity fixture invalid");
  return {
    schema: "lorelum.judge.gate-policy/v2",
    id: "policy",
    definitionIdentity: definitionId.identity,
    instrumentIdentity: instrumentId.identity,
    scopes: [{ taskClass: "code", evidenceShape: "code", criterionIds }],
    criteria: criterionIds.map((criterionId) => ({
      criterionId,
      acceptedVerdicts: ["met"],
      requiredCaseKinds: ["decisive", "equivalent", "anti"],
    })),
    minimumAgreement: 1,
    minimumGroupsPerCaseKind: 1,
    confidenceLevel: 0.95,
    maximumFalseAcceptRate: 0.05,
    maximumFalseRejectRate: 0.1,
    maximumAbstentionRate: 0.2,
    maximumDisagreementRate: 0.2,
    onUncalibrated: "diagnostic",
  };
}

export function enforcedGate(
  review: EvidenceReviewResult,
  criterionId: string,
  evidenceId: string,
) {
  if (!review.review?.ok) throw new Error("Expected a successful program review");
  const reviewed = review.review.value;
  const attempt = reviewed.execution.attempts[0];
  if (!attempt?.run || !attempt.evidenceBundle) throw new Error("missing observation");
  const { run, evidenceBundle } = attempt;
  const policy = {
    ...gatePolicy(reviewed, [criterionId]),
    maximumFalseAcceptRate: 1,
    maximumFalseRejectRate: 1,
    maximumAbstentionRate: 1,
    maximumDisagreementRate: 1,
  };
  const calibrationInput = {
    definition: reviewed.definition,
    instrument: reviewed.instrument,
    policy,
    validFrom: new Date(Date.now() - 86_400_000).toISOString(),
    validUntil: new Date(Date.now() + 86_400_000).toISOString(),
    dataset: {
      schema: "lorelum.judge.calibration-dataset/v1",
      id: "clock-fixture",
      definitionIdentity: run.definitionIdentity,
      instrumentIdentity: run.instrumentIdentity,
      taskGroups: ["decisive", "equivalent", "anti"].map((caseKind, index) => {
        const verdict = caseKind === "anti" ? "unmet" : "met";
        return {
          id: caseKind,
          taskIdentity: `sha256:${String(index).repeat(64)}`,
          split: "holdout",
          taskClass: "code",
          evidenceShape: "code",
          cases: [
            {
              id: caseKind,
              criterionId,
              expectedVerdict: verdict,
              caseKind,
              provenance: { origin: "user", ref: "clock-fixture" },
              evidenceIds: [evidenceId],
              observations: [
                {
                  id: caseKind,
                  status: "completed",
                  run: {
                    ...run,
                    id: caseKind,
                    verdicts: run.verdicts.map((item) => ({ ...item, verdict })),
                  },
                  evidenceBundle,
                },
              ],
            },
          ],
        };
      }),
    },
  };
  const built = buildCalibration(calibrationInput);
  if (!built.ok) throw new Error(JSON.stringify(built.issues));
  const calibration = loadVerifiedCalibration({
    ...calibrationInput,
    report: built.value.report,
    artifact: { ...built.value.artifacts[0], status: "enforced" },
  });
  if (!calibration.ok) throw new Error(JSON.stringify(calibration.issues));
  return {
    gate: {
      id: "gate",
      taskClass: "code",
      evidenceShape: "code",
      policy,
      calibration: calibration.value,
    },
    validFrom: calibrationInput.validFrom,
    validUntil: calibrationInput.validUntil,
  };
}
