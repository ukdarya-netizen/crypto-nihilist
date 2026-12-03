import { test } from "node:test";
import assert from "node:assert/strict";
import { SHORT_MAX_CROWD_LONG_PCT, shortCrowdLong } from "./entry-rules-1203";

test("short crowd filter: above 75% long accounts blocks, at or below allows, no data allows", () => {
  assert.equal(SHORT_MAX_CROWD_LONG_PCT, 75);
  assert.equal(shortCrowdLong(80.2).block, true);
  assert.equal(shortCrowdLong(75.01).block, true);
  assert.equal(shortCrowdLong(75).block, false);
  assert.equal(shortCrowdLong(60).block, false);
  assert.equal(shortCrowdLong(null).block, false);
  assert.equal(shortCrowdLong(Number.NaN).block, false);
});
