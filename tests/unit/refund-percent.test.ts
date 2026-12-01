import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parsePercent, percentLabel, percentOfTotal } from "../../packages/core/refund-percent.ts";

describe("Teilerstattung in Prozent", () => {
  it("reads percent input", () => {
    assert.equal(parsePercent("25"), 25);
    assert.equal(parsePercent(" 50 % "), 50);
    assert.equal(parsePercent("12,5"), 12.5);
    assert.equal(parsePercent("100"), 100);
    for (const bad of ["", "0", "101", "-5", "abc", "1,2,3"]) assert.equal(parsePercent(bad), null, bad);
  });
  it("computes the share of the order total to the cent", () => {
    assert.equal(percentOfTotal(8.92, 25), "2,23");
    assert.equal(percentOfTotal(8.92, 50), "4,46");
    assert.equal(percentOfTotal(8.92, 100), "8,92");
    assert.equal(percentOfTotal(24.99, 33), "8,25");
    assert.equal(percentOfTotal(0, 25), null);
    assert.equal(percentOfTotal(10, 0), null);
  });
  it("labels the percent German style", () => {
    assert.equal(percentLabel(12.5), "12,5");
    assert.equal(percentLabel(25), "25");
  });
});
