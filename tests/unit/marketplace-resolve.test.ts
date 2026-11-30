import { test } from "node:test";
import assert from "node:assert/strict";
import { marketplaceResolve } from "../../packages/core/marketplace-resolve.ts";

test("open at Amazon: newest buyer mail after our last answer", () => {
  assert.deepEqual(marketplaceResolve("amazon", [
    { direction: "inbound", kind: "customer", received_at: "2026-11-04T17:32:00Z" },
    { direction: "outbound", kind: "reply", received_at: "2026-11-11T12:08:00Z" },
    { direction: "inbound", kind: "customer", received_at: "2026-11-11T17:24:00Z" },
  ]), { platform: "amazon", state: "open" });
});

test("answered through the relay (also from Seller Central): nothing left at Amazon", () => {
  assert.deepEqual(marketplaceResolve("amazon", [
    { direction: "inbound", kind: "customer", received_at: "2026-11-04T17:32:00Z" },
    { direction: "outbound", kind: "own_copy", received_at: "2026-11-05T08:00:00Z" },
  ]), { platform: "amazon", state: "answered" });
});

test("other platforms and cases without a buyer mail have no step", () => {
  assert.equal(marketplaceResolve("email", [{ direction: "inbound", kind: "customer", received_at: "2026-11-04T17:32:00Z" }]), null);
  assert.equal(marketplaceResolve("amazon", []), null);
});
