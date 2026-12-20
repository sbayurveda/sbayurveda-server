// Reminder texts and "bought together". MSG91 is replaced by a local server,
// so no message leaves here.

import { test, before, after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const MSG = 4761;
const texts = [];
let refuse = false;
const msg91 = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const b = JSON.parse(body);
    texts.push({ template: b.template_id, to: b.recipients[0].mobiles, link: b.recipients[0].var1 });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(refuse ? { type: "error", message: "no" } : { type: "success", message: "id" }));
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const STORE = mkdtempSync(join(tmpdir(), "sba-reminders-"));
process.env.STORE_DIR = STORE;
process.env.MSG91_BASE_URL = `http://127.0.0.1:${MSG}`;
process.env.MSG91_AUTH_KEY = "test-key";
const R = await import("../reminders.js");

before(() => new Promise((ok) => msg91.listen(MSG, "127.0.0.1", ok)));
after(() => { msg91.close(); rmSync(STORE, { recursive: true, force: true }); });

const DAY = 24 * 60 * 60 * 1000;
// 12:30 in India on a fixed day.
const NOON = Date.UTC(2026, 11, 18, 7, 0);
const iso = (t) => new Date(t).toISOString();
let nextId = 1;
const order = ({ phone = "9812345678", daysAgo = 30, status = "delivered", items = [[11, 1], [22, 2]], smsSent = [], ship = "" } = {}) => ({
  id: nextId, number: String(1000 + nextId++), status, smsSent,
  dateCreated: iso(NOON - daysAgo * DAY),
  billing: { phone }, shipping: { phone: ship },
  lineItems: items.map(([productId, qty]) => ({ productId, qty })),
});

function fakeWc(list) {
  const notes = [];
  return {
    notes,
    load: async (id) => structuredClone(list.find((o) => o.id === id)),
    save: async (id, changes) => { const o = list.find((x) => x.id === id); Object.assign(o, changes); return structuredClone(o); },
    note: async (id, text) => { notes.push([id, text]); },
  };
}

beforeEach(() => {
  texts.length = 0;
  refuse = false;
  process.env.MSG91_REORDER_TEMPLATE = "tpl-reorder";
  process.env.MSG91_CHECKOUT_TEMPLATE = "tpl-checkout";
});

describe("the link", () => {
  test("carries product ids and quantities only, with the campaign for the Source column", () => {
    const link = R.linkFor([{ productId: 11, qty: 1 }, { id: "wc-22", qty: 2 }, { productId: 11, qty: 1 }, { productId: "x" }], "reorder");
    assert.equal(link, "https://sbayurveda.com/track-order?cart=11x2.22x2&utm_source=sms&utm_medium=sms&utm_campaign=reorder");
  });

  test("keeps quantities sane and the list short", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ productId: i + 1, qty: 99 }));
    const p = R.basketParam(many);
    assert.equal(p.split(".").length, 8);
    assert.ok(p.startsWith("1x20."));
  });
});

describe("daytime", () => {
  test("10:00 to 20:00 India time only", () => {
    assert.equal(R.daytime(Date.UTC(2026, 11, 18, 4, 29)), false); // 09:59
    assert.equal(R.daytime(Date.UTC(2026, 11, 18, 4, 30)), true);  // 10:00
    assert.equal(R.daytime(Date.UTC(2026, 11, 18, 14, 29)), true); // 19:59
    assert.equal(R.daytime(Date.UTC(2026, 11, 18, 14, 30)), false); // 20:00
  });
});

describe("who gets a reorder text", () => {
  test("a delivered order four to five weeks old, once per number, the newest one", () => {
    const a = order({ daysAgo: 31 });
    const b = order({ daysAgo: 29 }); // same number, ordered again since a
    const ids = R.dueForReorder([a, b], NOON).map((o) => o.id);
    assert.deepEqual(ids, [b.id]);
  });

  test("not too early, not too late, not undelivered, not twice", () => {
    const list = [
      order({ phone: "9800000001", daysAgo: 20 }),
      order({ phone: "9800000002", daysAgo: 60 }),
      order({ phone: "9800000003", status: "cancelled" }),
      order({ phone: "9800000004", smsSent: ["reorder"] }),
      order({ phone: "12345" }),
    ];
    assert.deepEqual(R.dueForReorder(list, NOON), []);
  });

  test("not when they have ordered again since, under either number", () => {
    const old = order({ phone: "9800000005", daysAgo: 30 });
    const again = order({ phone: "9811111111", ship: "9800000005", daysAgo: 3, status: "processing" });
    assert.deepEqual(R.dueForReorder([old, again], NOON), []);
  });
});

describe("sending", () => {
  test("reorder: marked on the order, sent with the basket link, noted", async () => {
    const list = [order({ phone: "9822222222", daysAgo: 30 })];
    const wc = fakeWc(list);
    const r = R.createReminders({ wc, orders: () => list });
    await r.sweep(NOON);
    assert.deepEqual(list[0].smsSent, ["reorder"]);
    assert.equal(texts.length, 1);
    assert.deepEqual([texts[0].template, texts[0].to], ["tpl-reorder", "919822222222"]);
    assert.match(texts[0].link, /cart=11x1\.22x2&.*utm_campaign=reorder$/);
    assert.match(wc.notes[0][1], /Reorder reminder SMS sent/);
    await r.sweep(NOON + 60 * 60 * 1000);
    assert.equal(texts.length, 1, "never twice");
  });

  test("a refused message is not retried and is noted", async () => {
    refuse = true;
    const list = [order({ phone: "9833333333", daysAgo: 30 })];
    const wc = fakeWc(list);
    await R.createReminders({ wc, orders: () => list }).sweep(NOON);
    assert.deepEqual(list[0].smsSent, ["reorder"]);
    assert.match(wc.notes[0][1], /not sent/);
  });

  test("nothing at night, and nothing with the template unset", async () => {
    const list = [order({ phone: "9844444444", daysAgo: 30 })];
    await R.createReminders({ wc: fakeWc(list), orders: () => list }).sweep(Date.UTC(2026, 11, 18, 18, 0));
    delete process.env.MSG91_REORDER_TEMPLATE;
    await R.createReminders({ wc: fakeWc(list), orders: () => list }).sweep(NOON);
    assert.equal(texts.length, 0);
    assert.deepEqual(list[0].smsSent, []);
  });
});

describe("finish your order", () => {
  const items = [{ id: "wc-11", qty: 1 }];

  test("one text an hour later, once the order copy is fresh", async () => {
    const list = [];
    let synced = NOON;
    const r = R.createReminders({ wc: fakeWc(list), orders: () => list, syncedAt: () => synced });
    assert.equal(r.checkoutStarted({ phone: "+91 98555 55555", items }, NOON), true);
    await r.sweep(NOON + 30 * 60 * 1000);
    assert.equal(texts.length, 0, "too soon");
    await r.sweep(NOON + 61 * 60 * 1000);
    assert.equal(texts.length, 0, "order copy not refreshed since the wait ended");
    synced = NOON + 62 * 60 * 1000;
    await r.sweep(NOON + 63 * 60 * 1000);
    assert.equal(texts.length, 1);
    assert.deepEqual([texts[0].template, texts[0].to], ["tpl-checkout", "919855555555"]);
    assert.match(texts[0].link, /cart=11x1&.*utm_campaign=checkout_reminder$/);
    await r.sweep(NOON + 2 * 60 * 60 * 1000);
    assert.equal(texts.length, 1);
  });

  test("nothing if they ordered, under either number", async () => {
    const list = [];
    const r = R.createReminders({ wc: fakeWc(list), orders: () => list, syncedAt: () => Date.now() * 2 });
    r.checkoutStarted({ phone: "9866666666", items }, NOON);
    list.push(order({ phone: "9877777777", ship: "9866666666", daysAgo: -0.01, status: "processing" }));
    await r.sweep(NOON + 70 * 60 * 1000);
    assert.equal(texts.length, 0);
  });

  test("ignores bad numbers, empty baskets, and everything while switched off", () => {
    const r = R.createReminders({ wc: fakeWc([]), orders: () => [] });
    assert.equal(r.checkoutStarted({ phone: "12345", items }, NOON), false);
    assert.equal(r.checkoutStarted({ phone: "9888888888", items: [] }, NOON), false);
    delete process.env.MSG91_CHECKOUT_TEMPLATE;
    assert.equal(r.checkoutStarted({ phone: "9888888888", items }, NOON), false);
  });

  test("one reminder per number per week across both kinds", async () => {
    const list = [order({ phone: "9899999999", daysAgo: 30 })];
    const r = R.createReminders({ wc: fakeWc(list), orders: () => list, syncedAt: () => Infinity });
    await r.sweep(NOON); // reorder goes
    r.checkoutStarted({ phone: "9899999999", items }, NOON);
    await r.sweep(NOON + 2 * 60 * 60 * 1000);
    assert.equal(texts.length, 1);
  });
});

describe("bought together", () => {
  const o = (ids, status = "completed") => ({ status, lineItems: ids.map((productId) => ({ productId })) });

  test("pairs seen at least three times, most common first", () => {
    const list = [o([1, 2]), o([1, 2]), o([1, 2, 3]), o([1, 3]), o([1, 3]), o([1, 3]), o([1, 4]), o([1, 4]), o([1, 2], "cancelled")];
    assert.deepEqual(R.boughtTogether(list), { 1: [3, 2], 2: [1], 3: [1] });
  });

  test("nothing from a pair seen once or twice", () => {
    assert.deepEqual(R.boughtTogether([o([5, 6]), o([5, 6])]), {});
  });
});

describe("the admin report", () => {
  test("texts by day, orders that came through each link, taps, and online share", () => {
    const at = (d, h = 6) => Date.UTC(2026, 11, d, h);
    const events = [
      { at: at(10), kind: "reorder" }, { at: at(11), kind: "reorder" }, { at: at(11), kind: "checkout_reminder" },
      { at: at(12), kind: "together_add" }, { at: at(1), kind: "reorder" }, // outside the range
    ];
    const o = (id, day, campaign, total, cod, status = "processing") => ({
      id, number: String(id), dateCreated: `2026-12-${day}T12:00:00`, utmCampaign: campaign, total, status,
      paymentMethod: cod ? "cod" : "razorpay", billing: { first_name: "A", last_name: "B" },
    });
    const orders = [o(1, 11, "reorder", 500, false), o(2, 12, "reorder", 300, true), o(3, 12, "checkout_reminder", 700, true),
      o(4, 12, "", 900, false), o(5, 12, "reorder", 400, false, "cancelled"), o(6, "01", "reorder", 100, false)];
    const r = R.reminderReport(orders, events, { from: "2026-12-10", to: "2026-12-18" });
    assert.deepEqual(r.reorder, { texts: 2, orders: 2, value: 800, online: 1 });
    assert.deepEqual(r.checkout_reminder, { texts: 1, orders: 1, value: 700, online: 0 });
    assert.deepEqual(r.together, { taps: 1 });
    assert.deepEqual(r.payment, { orders: 4, online: 2 });
    assert.deepEqual(r.rows.map((x) => x.number), ["3", "2", "1"]);
  });

  test("the log keeps what was sent across a restart, and nothing it shouldn't", () => {
    const file = join(STORE, "log-test.json");
    const a = R.createLog(file);
    a.add("reorder", 1);
    a.add("nonsense", 2);
    assert.deepEqual(R.createLog(file).rows, [{ at: 1, kind: "reorder" }]);
  });

  test("a sent text is logged", async () => {
    const list = [order({ phone: "9812121212", daysAgo: 30 })];
    const log = R.createLog(join(STORE, "log-send.json"));
    await R.createReminders({ wc: fakeWc(list), orders: () => list, log }).sweep(NOON);
    assert.deepEqual(log.rows.map((e) => e.kind), ["reorder"]);
  });
});

test("orders from Google ads are counted from the landing address", async () => {
  const { cameFromGoogleAd } = await import("../woocommerce.js");
  const { reminderReport } = await import("../reminders.js");
  const meta = (o) => Object.entries(o).map(([k, value]) => ({ key: `_wc_order_attribution_${k}`, value }));
  const at = (url) => cameFromGoogleAd(meta({ source_type: "organic", utm_source: "www.google.com", session_entry: url }));
  assert.equal(at("https://sbayurveda.com/product/1?gclid=abc"), true);
  assert.equal(at("https://sbayurveda.com/product/1?x=1&gad_source=1"), true);
  assert.equal(at("https://sbayurveda.com/product/1?srsltid=abc"), false);
  assert.equal(at("https://sbayurveda.com/product/1?gclid="), false);
  assert.equal(cameFromGoogleAd(meta({ utm_source: "google", utm_medium: "cpc" })), true);
  assert.equal(cameFromGoogleAd([]), false);

  const o = (id, adClick, status, total) => ({ id, number: String(id), dateCreated: "2026-12-15T10:00:00", adClick, status, total, paymentMethod: "cod" });
  const r = reminderReport(
    [o(1, true, "shipped", 500), o(2, true, "cancelled", 900), o(3, false, "shipped", 700), o(4, true, "pending", 50)],
    [], { from: "2026-12-14", to: "2026-12-18" },
  );
  assert.deepEqual(r.ads, { orders: 1, value: 500, cancelled: 1 });
  assert.equal(r.payment.orders, 2);
});
