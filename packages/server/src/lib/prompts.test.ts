import { test } from "node:test";
import assert from "node:assert/strict";
import { DIAGNOSIS } from "./diagnosis.js";
import { applyStepBudget, buildNoProviderPrompt, PLAIN_LANGUAGE, buildUnifiedModePrompt, EVIDENCE_GROUNDING } from "./shared-prompts.js";
import { directModeSystemPrompt as nrDirect } from "../providers/newrelic/prompts.js";
import { gcpDirectModeSystemPrompt as gcpDirect } from "../providers/gcp/prompts.js";
import { directModeSystemPrompt as posthogDirect } from "../providers/posthog/prompts.js";

const unified = buildUnifiedModePrompt(["# FakeProvider\n(fragment)"], 50);
const allPrompts: Array<[string, string]> = [
  ["unified", unified],
  ["newrelic direct", nrDirect],
  ["gcp direct", gcpDirect],
  ["posthog direct", posthogDirect],
];

test("shared instructions appear once across providers and use the run budget", () => {
  for (const [name, prompt] of allPrompts) {
    for (const rule of [DIAGNOSIS, EVIDENCE_GROUNDING, PLAIN_LANGUAGE]) {
      assert.equal(prompt.split(rule).length, 2, name);
    }
    assert.match(prompt, /report_finding/);
    assert.doesNotMatch(prompt, /ack_nr_issue|close_nr_issue|set_timer/);
    assert.match(applyStepBudget(prompt, 17), /maximum of 17 steps/);
  }
  assert.match(unified, /# FakeProvider/);
  assert.match(unified, /maximum of 50 steps/);
  assert.doesNotMatch(buildNoProviderPrompt(), /report_finding|begin_analysis/);
});
