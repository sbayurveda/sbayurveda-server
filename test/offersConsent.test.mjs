import { test } from "node:test";
import assert from "node:assert/strict";
import os from "os";
import path from "path";
import fs from "fs";

process.env.ACCOUNT_SECRET = "test-secret";
const { audience, consentToken, checkConsentToken, consentLink, createConsentAsks, PREVIEW_ORDER } = await import("../offersConsent.js");

const o = (id, email, over = {}) => ({
  id, status: "completed", dateCreated: `2026-0${id}-01T10:00:00`,
  billing: { first_name: "Asha Rani", email }, offersOptIn: "", ...over,
});

test("one row per email, on the latest real order, first name only", () => {
  const rows = audience([
    o(1, "Asha@Example.com"),
    o(3, "asha@example.com"),
    o(4, "asha@example.com", { status: "failed" }),
    o(2, "ravi@example.com"),
  ]);
  assert.deepEqual(rows.find((r) => r.email === "asha@example.com"), { email: "asha@example.com", name: "Asha", orderId: 3 });
  assert.equal(rows.length, 2);
});

test("anyone who already answered, yes or no, is not asked", () => {
  const rows = audience([o(1, "a@x.com"), o(2, "a@x.com", { offersOptIn: "no" }), o(3, "b@x.com", { offersOptIn: "yes" }), o(4, "c@x.com")]);
  assert.deepEqual(rows.map((r) => r.email), ["c@x.com"]);
});

test("orders never paid for, and bad addresses, are skipped", () => {
  assert.deepEqual(audience([o(1, "a@x.com", { status: "pending" }), o(2, "not-an-email"), o(3, "")]), []);
});

test("the link's token works only for its own order", () => {
  assert.ok(checkConsentToken(42, consentToken(42)));
  assert.ok(checkConsentToken("42", consentToken(42)));
  assert.ok(!checkConsentToken(43, consentToken(42)));
  assert.ok(!checkConsentToken("42abc", consentToken(42)));
  assert.ok(!checkConsentToken(42, "short"));
  assert.match(consentLink("https://sbayurveda.com/", 42), /^https:\/\/sbayurveda\.com\/email-offers\?o=42&t=[\w-]{24}$/);
});

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "consent-")), "asked.json");

test("a dry run sends nothing", async () => {
  const calls = [];
  const asks = createConsentAsks({ file: tmp(), send: async (b) => calls.push(b) });
  const r = await asks.sendAsks({ orders: [o(1, "a@x.com"), o(2, "b@x.com")], siteUrl: "https://s", limit: 10 });
  assert.deepEqual(r, { dryRun: true, wouldSend: 2, waiting: 2 });
  assert.equal(calls.length, 0);
});

test("sending asks each person once, up to the limit, and remembers them", async () => {
  process.env.MSG91_AUTH_KEY = "k";
  const calls = [];
  const file = tmp();
  const asks = createConsentAsks({ file, send: async (b) => calls.push(b) });
  const orders = [o(1, "a@x.com"), o(2, "b@x.com"), o(3, "c@x.com")];
  const r = await asks.sendAsks({ orders, templateId: "tpl", siteUrl: "https://s", limit: 2, dryRun: false });
  assert.equal(r.sent, 2);
  assert.equal(r.waiting, 1);
  const body = calls[0];
  assert.equal(body.template_id, "tpl");
  assert.equal(body.domain, "mail.sbayurveda.com");
  assert.equal(body.from.email, "offers@mail.sbayurveda.com");
  assert.equal(body.recipients[0].variables.name, "Asha");
  assert.match(body.recipients[0].variables.link, /^https:\/\/s\/email-offers\?o=\d&t=/);
  // A fresh start reads the file: the two asked are not asked again.
  const again = createConsentAsks({ file, send: async (b) => calls.push(b) });
  const r2 = await again.sendAsks({ orders, templateId: "tpl", siteUrl: "https://s", limit: 10, dryRun: false });
  assert.equal(r2.sent, 1);
  assert.equal(calls[1].recipients[0].to[0].email, "c@x.com");
});

test("a test goes only to the given address, with a preview link, and counts nobody as asked", async () => {
  const calls = [];
  const asks = createConsentAsks({ file: tmp(), send: async (b) => calls.push(b) });
  const orders = [o(1, "a@x.com")];
  const r = await asks.sendAsks({ orders, templateId: "tpl", siteUrl: "https://s", dryRun: false, testTo: "Owner@Shop.com" });
  assert.equal(r.sent, 1);
  assert.equal(calls[0].recipients[0].to[0].email, "owner@shop.com");
  assert.match(calls[0].recipients[0].variables.link, new RegExp(`o=${PREVIEW_ORDER}&`));
  assert.equal(asks.status(orders).asked, 0);
});

test("a refusal stops the run and nothing more is marked asked", async () => {
  const asks = createConsentAsks({ file: tmp(), send: async () => { throw new Error("quota used up"); } });
  const r = await asks.sendAsks({ orders: [o(1, "a@x.com")], templateId: "tpl", siteUrl: "https://s", limit: 5, dryRun: false });
  assert.deepEqual([r.sent, r.failures], [0, ["quota used up"]]);
  assert.equal(r.waiting, 1);
});

test("status counts each person's latest answer", () => {
  const asks = createConsentAsks({ file: tmp(), send: async () => {} });
  const s = asks.status([o(1, "a@x.com", { offersOptIn: "no" }), o(2, "a@x.com", { offersOptIn: "yes" }), o(3, "b@x.com", { offersOptIn: "no" }), o(4, "c@x.com")]);
  assert.deepEqual(s, { asked: 0, waiting: 1, yes: 1, no: 1 });
});

test("the planned send runs once, on time, and not if far too late", async () => {
  process.env.MSG91_AUTH_KEY = "k";
  const plan = { id: "p1", at: "2027-01-01T04:30:00.000Z", templateId: "tpl", limit: 10 };
  const orders = [o(1, "a@x.com"), o(2, "b@x.com")];
  let clock = new Date("2027-01-01T04:00:00.000Z");
  const calls = [];
  const file = tmp();
  const asks = createConsentAsks({ file, send: async (b) => calls.push(b), now: () => clock });
  assert.equal((await asks.runPlanned({ plan, orders, siteUrl: "https://s" })).skipped, "not yet");
  clock = new Date("2027-01-01T04:31:00.000Z");
  const r = await asks.runPlanned({ plan, orders, siteUrl: "https://s" });
  assert.equal(r.sent, 2);
  assert.equal((await asks.runPlanned({ plan, orders, siteUrl: "https://s" })).skipped, "already done");
  assert.match(asks.planState(plan), /sent 2/);
  assert.equal(asks.status(orders).asked, 2);
  // A restart reads the file and does not send again.
  const again = createConsentAsks({ file, send: async (b) => calls.push(b), now: () => clock });
  assert.equal((await again.runPlanned({ plan, orders, siteUrl: "https://s" })).skipped, "already done");
  assert.equal(calls.length, 1);

  const late = createConsentAsks({ file: tmp(), send: async (b) => calls.push(b), now: () => new Date("2027-01-01T12:00:00.000Z") });
  assert.equal((await late.runPlanned({ plan, orders, siteUrl: "https://s" })).skipped, "too late");
});
