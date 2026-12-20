import test from "node:test";
import assert from "node:assert/strict";
import { learningTrail } from "./memory.js";

test("learning keeps the technique and outcome without case details", () => {
  const trail = learningTrail([
    { query: "SELECT count(*) FROM Log WHERE app='private' FACET route SINCE 3 hours ago -- case", results: [{ route: "private" }] },
    { query: "SELECT * FROM Log WHERE id=456789", results: { error: "private" } },
    { query: "demo-catalog-alert", results: [] },
    { query: 'logs: {"filter":"private', results: [] },
  ]);
  assert.deepEqual(trail.map((q) => q.outcome), ["rows", "failed", "empty", "empty"]);
  assert.match(trail[0].query, /FACET route SINCE \? hours ago/);
  assert.doesNotMatch(JSON.stringify(trail), /case|private|catalog|456789/);
});
