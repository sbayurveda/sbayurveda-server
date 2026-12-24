// Paying a COD order online, end to end: the real server against a pretend
// Razorpay, WooCommerce and Shiprocket. No money and no message leaves here.

import { test, before, after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createPayLinks, onlineAmount, reasonNotPayable, payLinkReport, parseSmsCode, openedLink } from "../payLink.js";
import { mapAdminOrder } from "../woocommerce.js";

const [WC, RZP, SHIP, ON, OFF, OURS, MSG] = [4741, 4742, 4743, 4744, 4745, 4746, 4747];
const SECRET = "hook-secret";
const PHONE = "9812345678";

const orders = new Map();
const links = new Map();
const notes = [];
const shipments = [];
const texts = [];        // sent by MSG91
const rzpTexts = [];     // link ids Razorpay was asked to text
let msgMode = "ok";      // ok | refuse
let failNotify = false;
let rzpMode = "ok";      // ok | down
let failSaves = 0;       // WooCommerce refuses this many order updates
let servers = [], fakes = [], dir, token;

const body = (req) => new Promise((resolve) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => resolve(raw ? JSON.parse(raw) : {}));
});
const reply = (res, data, status = 200) => {
  res.writeHead(status, { "content-type": "application/json", "x-wp-totalpages": "1" });
  res.end(JSON.stringify(data));
};
const listen = (port, fn) => fakes.push(http.createServer(fn).listen(port));
const sum = (a) => a.reduce((n, x) => n + Number(x.total || 0), 0);

function fakeWoo() {
  listen(WC, async (req, res) => {
    if (req.url.includes("/wc/store/v1/products")) {
      return reply(res, [{ id: 1, name: "Test", is_purchasable: true, is_in_stock: true, prices: { price: "90000", regular_price: "95000" } }]);
    }
    const id = Number(req.url.match(/orders\/(\d+)/)?.[1]);
    if (/\/notes$/.test(req.url)) { notes.push((await body(req)).note); return reply(res, { id: 1 }); }
    if (req.method === "POST" && /\/orders$/.test(req.url)) {
      const b = await body(req);
      return reply(res, addOrder({ ...b, status: b.status }));
    }
    const o = orders.get(id);
    if (!o) return reply(res, req.url.includes("?") ? [...orders.values()] : { code: "not_found" }, req.url.includes("?") ? 200 : 404);
    if (req.method === "PUT") {
      if (failSaves > 0) { failSaves -= 1; return reply(res, {}, 503); }
      const { meta_data: meta = [], set_paid: setPaid, fee_lines: fees, ...rest } = await body(req);
      Object.assign(o, rest);
      for (const f of fees || []) if (f.name === null) o.fee_lines = o.fee_lines.filter((x) => x.id !== f.id);
      for (const m of meta) o.meta_data = [...o.meta_data.filter((x) => x.key !== m.key), m];
      o.total = (sum(o.line_items) + sum(o.fee_lines)).toFixed(2);
      // As in WooCommerce: ignored unless the order is awaiting payment.
      if (setPaid && ["pending", "failed"].includes(o.status)) Object.assign(o, { status: "processing", date_paid: "2026-12-17T10:00:00" });
    }
    reply(res, o);
  });
}

function addOrder(over = {}) {
  const id = 9001 + orders.size;
  const o = {
    id, number: String(id), status: "processing", payment_method: "cod", payment_method_title: "Cash on Delivery",
    date_created: new Date().toISOString(), date_paid: null,
    billing: { first_name: "Asha", last_name: "R", phone: PHONE, email: "a@example.com", address_1: "1 Road", city: "Karnal", state: "Haryana", postcode: "132001" },
    ...over,
    line_items: [{ id: 1, product_id: 1, name: "Test", quantity: 1, total: "900.00", subtotal: "900.00", total_tax: "0" }],
    fee_lines: over.fee_lines || [{ id: 71, name: "Cash on Delivery Fee", total: "36.00", total_tax: "0" }],
    meta_data: over.meta_data || [],
  };
  o.fee_lines = o.fee_lines.map((f, i) => ({ id: 71 + i, ...f }));
  o.total = (sum(o.line_items) + sum(o.fee_lines)).toFixed(2);
  orders.set(id, o);
  return o;
}

function fakeRazorpay() {
  listen(RZP, async (req, res) => {
    if (rzpMode === "down") return reply(res, { error: { description: "down" } }, 500);
    const url = new URL(req.url, "http://x");
    const [, , , id, action] = url.pathname.split("/");
    const bad = (description) => reply(res, { error: { code: "BAD_REQUEST_ERROR", description } }, 400);
    if (req.method === "POST" && !id) {
      const b = await body(req);
      const link = { ...b, id: `plink_Test${String(links.size).padStart(6, "0")}`, short_url: `https://rzp.io/rzp/t${links.size}`, status: "created", amount_paid: 0, payments: null };
      links.set(link.id, link);
      return reply(res, link);
    }
    if (!id) {
      const pid = url.searchParams.get("payment_id");
      return reply(res, { payment_links: [...links.values()].filter((l) => l.payments?.some((p) => p.payment_id === pid)) });
    }
    const link = links.get(id);
    if (!link) return bad("The id provided does not exist");
    if (id && action === "notify_by") {
      if (failNotify) return bad("sms failed");
      rzpTexts.push(id);
      return reply(res, { success: true });
    }
    if (action === "cancel") {
      if (link.status === "paid") return bad("cannot cancel or expire an already paid/partially paid link");
      if (link.status !== "created") return bad("cannot cancel or expire an expired link");
      link.status = "cancelled";
    }
    reply(res, link);
  });
}

function fakeMsg91() {
  listen(MSG, async (req, res) => {
    const b = await body(req);
    if (msgMode === "refuse") return reply(res, { type: "error", message: "no" });
    texts.push({ template: b.template_id, ...b.recipients[0] });
    reply(res, { type: "success", message: "1" });
  });
}

function fakeShiprocket() {
  listen(SHIP, async (req, res) => {
    const b = req.method === "POST" ? await body(req) : {};
    if (req.url.endsWith("/auth/login")) return reply(res, { token: "t" });
    if (req.url.endsWith("/settings/company/pickup")) return reply(res, { data: { shipping_address: [{ pickup_location: "Primary", pin_code: "136156" }] } });
    if (req.url.endsWith("/orders/create/adhoc")) { shipments.push(b); return reply(res, { order_id: 1, shipment_id: 2 }); }
    if (req.url.endsWith("/courier/assign/awb")) return reply(res, { awb_assign_status: 1, response: { data: { awb_code: "AWB1", courier_name: "Test Courier" } } });
    reply(res, { pickup_status: 1, response: {} });
  });
}

async function startServer(port, env) {
  servers.push(spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env, PORT: String(port), RAZORPAY_KEY_ID: "x", RAZORPAY_KEY_SECRET: "x", RAZORPAY_WEBHOOK_SECRET: SECRET,
      RAZORPAY_BASE_URL: `http://127.0.0.1:${RZP}`, SHIPROCKET_BASE_URL: `http://127.0.0.1:${SHIP}`,
      SHIPROCKET_EMAIL: "a", SHIPROCKET_PASSWORD: "b",
      WC_BASE_URL: `http://127.0.0.1:${WC}`, WC_CONSUMER_KEY: "ck", WC_CONSUMER_SECRET: "cs",
      ADMIN_USER: "tester", ADMIN_PASSWORD: "pw", ADMIN_TOKEN_SECRET: "secret",
      PENDING_ORDER_DIR: join(dir, `p${port}`), STORE_DIR: join(dir, `s${port}`), ...env,
    },
    stdio: "ignore",
  }));
  for (let i = 0; i < 75; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("server did not start");
}

const send = (path, data, { port = ON, admin = false, method = "POST", headers = {} } = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(admin ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify(data),
  }).then(async (r) => ({ status: r.status, ...(await r.json()) }));

const hook = (event) => send("/api/razorpay/webhook", event, {
  headers: { "x-razorpay-signature": crypto.createHmac("sha256", SECRET).update(JSON.stringify(event)).digest("hex") },
});
const captured = (id) => hook({ event: "payment.captured", payload: { payment: { entity: { id, order_id: `order_${id}` } } } });
const pay = (link, id = `pay_${link.id}`) => {
  Object.assign(link, { status: "paid", amount_paid: link.amount, payments: [{ payment_id: id, amount: link.amount, status: "captured" }] });
  return id;
};
const makeLink = async (o) => {
  const r = await send(`/api/admin/orders/${o.id}/pay-link`, {}, { admin: true });
  assert.equal(r.status, 200, r.error);
  return [...links.values()].find((l) => l.short_url === r.url);
};
const book = (o) => send(`/api/admin/orders/${o.id}/courier/book`, { weight: 0.5, length: 10, breadth: 10, height: 10, courierId: 1 }, { admin: true });
const linkMeta = (o, key = "_sba_pay_link") => JSON.parse(o.meta_data.find((m) => m.key === key)?.value || "{}");
const until = async (check) => {
  for (let i = 0; i < 60; i += 1) { if (check()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};
const assertPaidOnce = (o, id) => {
  assert.equal(o.payment_method, "razorpay");
  assert.equal(o.transaction_id, id);
  assert.ok(o.date_paid);
  assert.equal(o.status, "processing");
  assert.equal(o.total, "900.00");
  assert.equal(o.fee_lines.length, 0);
};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "sba-link-"));
  fakeWoo(); fakeRazorpay(); fakeShiprocket(); fakeMsg91();
  await Promise.all([startServer(ON, { COD_PAY_LINK: "on" }), startServer(OFF, { COD_PAY_LINK: "" }),
    startServer(OURS, { COD_PAY_LINK: "on", MSG91_AUTH_KEY: "k", MSG91_BASE_URL: `http://127.0.0.1:${MSG}`, MSG91_PAY_LINK_TEMPLATE: "tmpl-pay" })]);
  token = (await send("/api/admin/login", { username: "tester", password: "pw" })).token;
});
after(() => {
  servers.forEach((s) => s.kill());
  fakes.forEach((f) => { f.closeAllConnections?.(); f.close(); });
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { notes.length = 0; shipments.length = 0; rzpMode = "ok"; failSaves = 0; msgMode = "ok"; failNotify = false; texts.length = 0; rzpTexts.length = 0; });

describe("the price of paying online", () => {
  test("leaves out the COD fee and nothing else", () => {
    const o = mapAdminOrder(addOrder({ fee_lines: [{ name: "Cash on Delivery Fee", total: "36.00" }, { name: "Discount (X)", total: "-50.00" }] }));
    assert.deepEqual(onlineAmount(o), { amount: 850, saving: 36 });
  });
  test("is not offered once paid, shipped, cancelled or never COD", () => {
    const ok = mapAdminOrder(addOrder());
    assert.equal(reasonNotPayable(ok), "");
    for (const change of [{ isPaid: true }, { trackingCode: "A" }, { status: "cancelled" }, { status: "shipped" }, { paymentMethod: "razorpay" }]) {
      assert.notEqual(reasonNotPayable({ ...ok, ...change }), "", JSON.stringify(change));
    }
  });
});

describe("making the link", () => {
  test("a COD order gets one by itself, for the right amount, sent by SMS, for 24 hours", async () => {
    const r = await send("/api/cod-order", {
      items: [{ id: "wc-1", qty: 1 }],
      customer: { name: "Asha R", email: "a@example.com", phone: PHONE, flatBuilding: "1", area: "A", city: "Karnal", state: "Haryana", pincode: "132001" },
    });
    assert.equal(r.success, true);
    const mine = () => [...links.values()].filter((l) => l.notes.order_id === String(r.orderId));
    // The page asks at the same moment the server is making it.
    const offer = await send(`/api/order/${r.orderId}/pay-link`, { phone: PHONE });
    assert.equal(offer.available, true);
    assert.equal(offer.amount, 900);
    assert.equal(offer.saving, 36);
    assert.equal(mine().length, 1, "two requests at once still make one link");
    const [l] = mine();
    assert.equal(l.amount, 90000);
    assert.equal(l.accept_partial, false);
    assert.deepEqual(l.notify, { sms: true, email: false });
    assert.equal(l.customer.contact, `+91${PHONE}`);
    assert.ok(Math.abs(l.expire_by - Date.now() / 1000 - 86400) < 30);
    assert.equal(orders.get(r.orderId).payment_method, "cod", "nothing changes until it is paid");
  });

  test("is only shown to the phone number on the order", async () => {
    const o = addOrder();
    const count = links.size;
    assert.deepEqual(await send(`/api/order/${o.id}/pay-link`, { phone: "9899999999" }), { status: 200, available: false });
    assert.deepEqual(await send(`/api/order/${o.id}/pay-link`, {}), { status: 200, available: false });
    assert.equal(links.size, count);
  });

  test("Razorpay being down never stops the COD order", async () => {
    rzpMode = "down";
    const r = await send("/api/cod-order", { items: [{ id: "wc-1", qty: 1 }], customer: { name: "A", email: "a@example.com", phone: PHONE, flatBuilding: "1", area: "A", city: "K", state: "Haryana", pincode: "132001" } });
    assert.equal(r.success, true);
    assert.equal((await send(`/api/order/${r.orderId}/pay-link`, { phone: PHONE })).available, false);
  });

  test("a link that could not be saved on the order is cancelled", async () => {
    const o = addOrder();
    failSaves = 1;
    assert.equal((await send(`/api/admin/orders/${o.id}/pay-link`, {}, { admin: true })).status, 502);
    assert.equal([...links.values()].at(-1).status, "cancelled");
  });

  test("a changed order total replaces the old link", async () => {
    const o = addOrder();
    const first = await makeLink(o);
    o.fee_lines.push({ id: 99, name: "Discount (X)", total: "-100.00" });
    o.total = "836.00";
    const second = await makeLink(o);
    assert.equal(first.status, "cancelled");
    assert.equal(second.amount, 80000);
  });

  test("admin routes need a sign-in", async () => {
    const o = addOrder();
    assert.equal((await send(`/api/admin/orders/${o.id}/pay-link`, {})).status, 401);
    assert.equal((await send(`/api/admin/orders/${o.id}/pay-link/resolved`, {})).status, 401);
  });
});

describe("when the customer pays", () => {
  test("the COD order itself becomes paid, without the fee, and no second order appears", async () => {
    const o = addOrder();
    const id = pay(await makeLink(o));
    const before = orders.size;
    assert.equal((await captured(id)).status, 200);
    assertPaidOnce(o, id);
    assert.equal(orders.size, before);
    assert.equal(linkMeta(o).state, "paid");
  });

  test("webhook, link event and browser all arriving changes it only once", async () => {
    const o = addOrder();
    const l = await makeLink(o);
    const id = pay(l);
    const results = await Promise.all([
      captured(id),
      hook({ event: "payment_link.paid", payload: { payment_link: { entity: { id: l.id } } } }),
      send("/api/pay-link/confirm", { id: l.id }),
    ]);
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
    assert.deepEqual(results[2], { status: 200, paid: true, needsCheck: false, orderNumber: o.number, total: 900 });
    assertPaidOnce(o, id);
    assert.equal(notes.filter((n) => n.startsWith("Paid online")).length, 1);
  });

  test("an unpaid or made-up link proves nothing", async () => {
    const o = addOrder();
    const l = await makeLink(o);
    assert.equal((await send("/api/pay-link/confirm", { id: l.id })).paid, false);
    assert.equal((await send("/api/pay-link/confirm", { id: "plink_nothere123" })).status, 502);
    assert.equal((await send("/api/pay-link/confirm", { id: "../orders" })).status, 400);
    assert.equal(o.date_paid, null);
  });

  test("WooCommerce failing makes Razorpay send it again, and then it works", async () => {
    const o = addOrder();
    const id = pay(await makeLink(o));
    failSaves = 1;
    assert.equal((await captured(id)).status, 500);
    assert.equal((await captured(id)).status, 200);
    assertPaidOnce(o, id);
  });

  test("a held order is paid but stays held", async () => {
    const o = addOrder({ status: "on-hold" });
    pay(await makeLink(o));
    await captured(linkMeta(o).id.replace(/^/, "pay_"));
    assert.ok(o.date_paid);
    assert.equal(o.status, "on-hold");
  });

  test("a link someone made by hand in Razorpay is acknowledged and left alone", async () => {
    const l = { id: "plink_Hand000001", notes: null, status: "created", amount: 5000 };
    links.set(l.id, l);
    const before = orders.size;
    const r = await captured(pay(l));
    assert.equal(r.status, 200);
    assert.ok(r.ignored);
    assert.equal(orders.size, before);
  });

  test("a payment that belongs to no link is still refused, so Razorpay retries", async () => {
    assert.equal((await captured("pay_unknown")).status, 500);
  });
});

describe("never collecting twice", () => {
  test("booking the courier cancels the link and collects cash", async () => {
    const o = addOrder();
    const l = await makeLink(o);
    const r = await book(o);
    assert.equal(r.status, 200, r.error);
    assert.equal(l.status, "cancelled");
    assert.equal(shipments[0].payment_method, "COD");
    assert.equal(shipments[0].sub_total, 936);
  });

  test("paid a moment before booking, webhook not yet here: goes out prepaid", async () => {
    const o = addOrder();
    const id = pay(await makeLink(o));
    const r = await book(o);
    assert.equal(r.status, 200, r.error);
    assert.equal(shipments[0].payment_method, "Prepaid");
    assert.equal(shipments[0].sub_total, 900);
    assertPaidOnce(o, id);
  });

  test("if the link can't be cancelled, no courier is booked", async () => {
    const o = addOrder();
    await makeLink(o);
    rzpMode = "down";
    const r = await book(o);
    assert.equal(r.status, 503);
    assert.match(r.error, /nothing was changed/);
    assert.equal(shipments.length, 0);
  });

  test("a payment landing after booking is flagged, never applied quietly", async () => {
    const o = addOrder();
    const l = await makeLink(o);
    await book(o);
    const id = pay(l); // it was already on its way when the link was cancelled
    assert.equal((await captured(id)).status, 200);
    assert.equal((await captured(id)).status, 200);
    assert.equal(o.payment_method, "cod");
    assert.equal(o.date_paid, null);
    assert.equal(linkMeta(o, "_sba_pay_issue").paymentId, id);
    assert.equal(linkMeta(o, "_sba_pay_issue").amount, 900);
    assert.equal(notes.filter((n) => n.startsWith("CHECK PAYMENT")).length, 1);
    const done = await send(`/api/admin/orders/${o.id}/pay-link/resolved`, {}, { admin: true });
    assert.equal(done.order.payIssue.resolved, true);
    await captured(id);
    assert.equal(linkMeta(o, "_sba_pay_issue").resolved, true, "a repeat does not bring the warning back");
  });

  test("an order edited after the link was sent is flagged instead of marked paid", async () => {
    const o = addOrder();
    const l = await makeLink(o);
    o.fee_lines.push({ id: 98, name: "Extra item", total: "500.00" });
    o.total = "1436.00";
    await captured(pay(l));
    assert.equal(o.date_paid, null);
    assert.match(linkMeta(o, "_sba_pay_issue").reason, /changed after the link was sent/);
  });

  test("cancelling the order, or typing a tracking number, cancels the link", async () => {
    for (const change of [{ status: "cancelled" }, { tracking: { trackingCode: "X1" } }]) {
      const o = addOrder();
      const l = await makeLink(o);
      assert.equal((await send(`/api/admin/orders/${o.id}`, change, { admin: true, method: "PATCH" })).status, 200);
      assert.ok(await until(() => l.status === "cancelled"), JSON.stringify(change));
    }
  });
});

describe("the regular check", () => {
  const api = (path, method = "GET") => fetch(`http://127.0.0.1:${RZP}/v1/payment_links/${path}`, { method }).then((r) => r.json());
  const razorpay = { paymentLink: { fetch: (id) => api(id), cancel: (id) => api(`${id}/cancel`, "POST") } };
  const wcApi = (id, method = "GET", data) => fetch(`http://127.0.0.1:${WC}/orders/${id}`, { method, body: data && JSON.stringify(data) }).then((r) => r.json());
  const sweep = (o) => createPayLinks({
    razorpay,
    wc: {
      load: async (id) => mapAdminOrder(await wcApi(id)),
      save: async (id, { payLink, payment }) => mapAdminOrder(await wcApi(id, "PUT", {
        meta_data: [{ key: "_sba_pay_link", value: JSON.stringify(payLink) }, ...(payment ? [{ key: "razorpay_payment_id", value: payment.id }] : [])],
        ...(payment ? { payment_method: "razorpay", transaction_id: payment.id, status: "pending", set_paid: true, fee_lines: payment.dropFeeIds.map((f) => ({ id: f, name: null })) } : {}),
      })),
      note: async () => {},
    },
  }).sweep([mapAdminOrder(o)]);

  test("finds a payment whose webhook never came", async () => {
    const o = addOrder();
    const id = pay(await makeLink(o));
    await sweep(o);
    assertPaidOnce(o, id);
  });
  test("closes the link of an order cancelled in WordPress", async () => {
    const o = addOrder();
    const l = await makeLink(o);
    o.status = "cancelled";
    await sweep(o);
    assert.equal(l.status, "cancelled");
    assert.equal(linkMeta(o).state, "closed");
  });
  test("leaves a live link alone, and skips orders without one", async () => {
    const o = addOrder();
    const l = await makeLink(o);
    assert.equal(await sweep(o), 1);
    assert.equal(l.status, "created");
    assert.equal(await sweep(addOrder()), 0);
  });
});

describe("the campaign report", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");
  const row = (over, link) => ({
    id: 1, number: "1", billing: { first_name: "A" }, isPaid: false, paymentMethod: "cod", payIssue: {},
    payLink: { state: "open", texts: 1, amount: 900, saving: 36, sentAt: now, expires: now + 1000, ...link }, ...over,
  });
  const paid = row({ isPaid: true, paymentMethod: "razorpay" }, { state: "paid", paidAmount: 900, paidAt: now });

  test("counts messages, payments, waiting, unpaid and flagged separately", () => {
    const r = payLinkReport([
      paid, row(), row({}, { state: "closed", texts: 2 }), row({}, { expires: now - 1 }),
      row({ payIssue: { paymentId: "p" } }, { state: "paid", paidAmount: 900 }),
      row({}, { sentAt: undefined }),
    ], { from: "2026-12-17", to: "2026-12-17" }, now);
    assert.deepEqual(r.total, { orders: 5, texts: 6, paid: 1, paidAmount: 900, saving: 36, waiting: 1, notPaid: 2, toCheck: 1 });
    assert.equal(r.days.length, 1);
  });

  test("a COD order paid in cash later is not counted as paid by link", () => {
    const r = payLinkReport([row({ isPaid: true }, { state: "closed" })], { from: "2026-12-17", to: "2026-12-17" }, now);
    assert.equal(r.total.paid, 0);
  });

  test("uses India's date, so a late evening belongs to the right day", () => {
    const late = row({}, { sentAt: Date.parse("2026-12-17T19:00:00Z") }); // 00:30 on the 18th in India
    assert.equal(payLinkReport([late], { from: "2026-12-18", to: "2026-12-18" }, now).total.orders, 1);
    assert.equal(payLinkReport([late], { from: "2026-12-17", to: "2026-12-17" }, now).total.orders, 0);
  });

  test("the live route adds up a real payment, and needs a sign-in", async () => {
    const get = (headers) => fetch(`http://127.0.0.1:${ON}/api/admin/pay-links/report?from=2020-01-01&to=2099-01-01`, { headers }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
    assert.equal((await get({})).status, 401);
    const auth = { Authorization: `Bearer ${token}` };
    const before = (await get(auth)).total;
    const o = addOrder();
    await captured(pay(await makeLink(o)));
    const after = (await get(auth)).total;
    assert.equal(after.paid - before.paid, 1);
    assert.equal(after.texts - before.texts, 1);
    assert.equal(after.paidAmount - before.paidAmount, 900);
  });
});

describe("the SMS in our own words", () => {
  const ours = async (o) => {
    const r = await send(`/api/admin/orders/${o.id}/pay-link`, {}, { admin: true, port: OURS });
    assert.equal(r.status, 200, r.error);
    return [...links.values()].find((l) => l.short_url === r.url);
  };
  const open = (p) => send("/api/pay-link/open", { p }, { port: OURS });

  test("carries both prices and our own link, and Razorpay stays quiet", async () => {
    const o = addOrder();
    const l = await ours(o);
    assert.ok(await until(() => texts.length === 1));
    assert.equal(l.notify.sms, false);
    const t = texts[0];
    assert.equal(t.template, "tmpl-pay");
    assert.equal(t.mobiles, `91${PHONE}`);
    assert.deepEqual([t.var1, t.var2, t.var3], [o.number, "900", "936"]);
    assert.equal(t.var4, `https://sbayurveda.com/track-order?p=${o.number}-${linkMeta(o).code}`);
    const sms = `Your SB Ayurveda order ${t.var1}: pay Rs ${t.var2} online now instead of Rs ${t.var3} on delivery: ${t.var4} - SB Ayurveda`;
    assert.ok(sms.length <= 160, `${sms.length} characters`);
    assert.equal(rzpTexts.length, 0);
    await ours(o);
    assert.equal(texts.length, 1, "copying the link again does not text again");
  });

  test("the link opens Razorpay's page, with the right code only", async () => {
    const o = addOrder();
    const l = await ours(o);
    const { code } = linkMeta(o);
    assert.deepEqual(await open(`${o.number}-${code}`), { status: 200, orderNumber: o.number, state: "open", url: l.short_url });
    const wrong = await open(`${o.number}-AAAAAAAA`);
    const nobody = await open("99999999-AAAAAAAA");
    assert.equal(wrong.status, 404);
    assert.deepEqual(wrong, nobody, "a wrong code looks the same as no such order");
    for (const p of ["", o.number, `${o.number}-`, "../1-AAAAAAAA", null]) assert.equal((await open(p)).status, 404);
  });

  test("an order without a link can't be opened with an empty code", () => {
    const o = mapAdminOrder(addOrder());
    assert.equal(openedLink(o, ""), null);
    assert.equal(openedLink(o, "undefined"), null);
    assert.equal(parseSmsCode("16302-AbC123x"), null);
  });

  test("once paid, shipped or expired it says so and gives no link", async () => {
    const a = addOrder();
    const id = pay(await ours(a));
    await captured(id);
    assert.deepEqual(await open(`${a.number}-${linkMeta(a).code}`), { status: 200, orderNumber: a.number, state: "paid" });
    const b = addOrder();
    await ours(b);
    await book(b);
    assert.deepEqual(await open(`${b.number}-${linkMeta(b).code}`), { status: 200, orderNumber: b.number, state: "closed" });
    const c = addOrder();
    await ours(c);
    assert.equal(openedLink(mapAdminOrder(c), linkMeta(c).code, Date.now() + 25 * 3600 * 1000).state, "closed");
  });

  test("MSG91 failing sends Razorpay's SMS instead", async () => {
    msgMode = "refuse";
    const o = addOrder();
    const l = await ours(o);
    assert.ok(await until(() => rzpTexts.includes(l.id)));
    assert.equal(linkMeta(o).texts, 1);
  });

  test("both failing is not counted as sent, and the link still works", async () => {
    msgMode = "refuse"; failNotify = true;
    const o = addOrder();
    await ours(o);
    assert.ok(await until(() => linkMeta(o).texts === 0));
    assert.equal((await open(`${o.number}-${linkMeta(o).code}`)).state, "open");
  });

  test("with no COD fee to save, Razorpay's neutral wording is used", async () => {
    const o = addOrder({ fee_lines: [{ name: "Cash on Delivery Fee", total: "0.00" }] });
    const l = await ours(o);
    assert.equal(l.notify.sms, true);
    assert.equal(texts.length, 0);
  });
});

describe("switched off", () => {
  test("no link is made or offered, and a courier books as before", async () => {
    const count = links.size;
    const r = await send("/api/cod-order", { items: [{ id: "wc-1", qty: 1 }], customer: { name: "A", email: "a@example.com", phone: PHONE, flatBuilding: "1", area: "A", city: "K", state: "Haryana", pincode: "132001" } }, { port: OFF });
    assert.equal(r.success, true);
    assert.deepEqual(await send(`/api/order/${r.orderId}/pay-link`, { phone: PHONE }, { port: OFF }), { status: 200, available: false });
    await new Promise((done) => setTimeout(done, 200));
    assert.equal(links.size, count);
  });
  test("a link sent earlier is still honoured", async () => {
    const o = addOrder();
    const l = await makeLink(o);
    const id = pay(l);
    assert.equal((await send("/api/pay-link/confirm", { id: l.id }, { port: OFF })).paid, true);
    assertPaidOnce(o, id);
  });
});
