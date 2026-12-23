import { test } from "node:test";
import assert from "node:assert/strict";
import { offersOptInMeta, OFFERS_OPT_IN_KEY } from "../woocommerce.js";

const at = new Date("2026-12-22T10:00:00.000Z");

test("a ticked box is saved as yes, with the time", () => {
  assert.deepEqual(offersOptInMeta({ offersOptIn: true }, at), [
    { key: OFFERS_OPT_IN_KEY, value: "yes" },
    { key: `${OFFERS_OPT_IN_KEY}_at`, value: "2026-12-22T10:00:00.000Z" },
    { key: `${OFFERS_OPT_IN_KEY}_source`, value: "checkout" },
  ]);
});

test("an unticked box is saved as no", () => {
  assert.equal(offersOptInMeta({ offersOptIn: false }, at)[0].value, "no");
});

test("no answer (old site, webhook fallback) saves nothing", () => {
  assert.deepEqual(offersOptInMeta({}, at), []);
  assert.deepEqual(offersOptInMeta(null, at), []);
  assert.deepEqual(offersOptInMeta({ offersOptIn: "yes" }, at), []);
});
