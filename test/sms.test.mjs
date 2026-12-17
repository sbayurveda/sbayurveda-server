// The SMS code end to end, against a pretend MSG91 and a pretend WooCommerce.
// No message leaves this machine.

import { test, before, after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const WC_PORT = 4731;
const MSG_PORT = 4732;
const ON_PORT = 4735;
const OFF_PORT = 4734;

process.env.MSG91_BASE_URL = `http://127.0.0.1:${MSG_PORT}`;
process.env.MSG91_AUTH_KEY = "test-key";
process.env.SMS_ORDER_UPDATES = "on";
const { TEMPLATES, mobile, reasonToSkip, orderSms } = await import("../sms.js");
const { requestOtp, checkOtp, _reset } = await import("../codOtp.js");

const texts = [];       // every SMS "sent"
let msg91 = "ok";       // ok | refuse | hang-up
const orders = new Map();
const notes = [];
let failOrders = false;
let wc, msg, servers = [], dir;

const body = (req) => new Promise((resolve) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => resolve(JSON.parse(raw || "{}")));
});
const reply = (res, data, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
};

function startFakes() {
  msg = http.createServer(async (req, res) => {
    const b = await body(req);
    if (msg91 === "hang-up") return req.socket.destroy();
    if (msg91 === "refuse") return reply(res, { type: "error", message: "IP not whitelisted" });
    texts.push({ key: req.headers.authkey, url: req.url, ...b, ...b.recipients[0] });
    reply(res, { type: "success", message: "req-1" });
  }).listen(MSG_PORT);

  wc = http.createServer(async (req, res) => {
    if (req.url.includes("/wc/store/v1/products")) {
      return reply(res, [{ id: 1, name: "Test", is_purchasable: true, is_in_stock: true, prices: { price: "50050", regular_price: "60000" } }]);
    }
    const id = Number(req.url.match(/orders\/(\d+)/)?.[1]);
    if (/\/notes$/.test(req.url)) { notes.push((await body(req)).note); return reply(res, { id: 1 }); }
    if (req.method === "POST" && /\/orders$/.test(req.url)) {
      if (failOrders) return reply(res, {}, 503);
      const b = await body(req);
      const n = 7001 + orders.size;
      orders.set(n, { ...b, id: n, number: String(n), total: "590.50", date_created: new Date().toISOString(), meta_data: b.meta_data || [] });
      return reply(res, orders.get(n));
    }
    if (id && orders.has(id)) {
      const o = orders.get(id);
      if (req.method === "PUT") {
        const { meta_data: meta = [], ...rest } = await body(req);
        Object.assign(o, rest);
        for (const m of meta) o.meta_data = [...o.meta_data.filter((x) => x.key !== m.key), m];
      }
      return reply(res, o);
    }
    res.setHeader("x-wp-totalpages", "1");
    reply(res, []);
  }).listen(WC_PORT);
}

async function startServer(port, env) {
  servers.push(spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env, PORT: String(port), RAZORPAY_KEY_ID: "x", RAZORPAY_KEY_SECRET: "x",
      WC_BASE_URL: `http://127.0.0.1:${WC_PORT}`, WC_CONSUMER_KEY: "ck", WC_CONSUMER_SECRET: "cs",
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

const send = (port, path, data, { token, method = "POST" } = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(data),
  }).then(async (r) => ({ status: r.status, ...(await r.json()) }));

const customer = (phone) => ({
  name: "Test", email: "t@example.com", phone, flatBuilding: "1", area: "A", city: "K", state: "Haryana", pincode: "136156",
});
const items = [{ id: "wc-1", qty: 1 }];
const meta = (o, key) => o.meta_data.find((m) => m.key === key)?.value;
const until = async (check) => {
  for (let i = 0; i < 50; i += 1) { if (check()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};
const textsFor = (kind) => texts.filter((t) => t.template_id === TEMPLATES[kind]);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "sba-sms-"));
  startFakes();
  await Promise.all([
    startServer(ON_PORT, { SMS_COD_OTP: "on", SMS_ORDER_UPDATES: "on" }),
    startServer(OFF_PORT, { SMS_COD_OTP: "", SMS_ORDER_UPDATES: "" }),
  ]);
});
after(() => {
  servers.forEach((s) => s.kill());
  wc.close(); msg.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { msg91 = "ok"; failOrders = false; texts.length = 0; notes.length = 0; _reset(); });

describe("with the switches off", () => {
  test("a COD order works as before and nobody is texted", async () => {
    assert.deepEqual(await send(OFF_PORT, "/api/cod-otp", { items, phone: "9811111111" }), { status: 200, required: false });
    const out = await send(OFF_PORT, "/api/cod-order", { items, customer: customer("9811111111") });
    assert.equal(out.status, 200);
    assert.equal(meta(orders.get(out.orderId), "_sba_phone_verified"), undefined);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(texts.length, 0);
  });
});

describe("a COD order with the phone check on", () => {
  test("wrong code refused, right code accepted, one order, one confirmation", async () => {
    const phone = "9822222222";
    const otp = await send(ON_PORT, "/api/cod-otp", { items, phone });
    assert.equal(otp.required, true);
    const sms = textsFor("codOtp")[0];
    assert.equal(sms.key, "test-key");
    assert.equal(sms.mobiles, "919822222222");
    assert.match(sms.var1, /^\d{6}$/);
    assert.match(sms.var2, /^\d+$/, "the operator drops anything but whole rupees");
    assert.ok(!JSON.stringify(otp).includes(sms.var1), "the code must not go back to the browser");

    const before = orders.size;
    const order = (code) => send(ON_PORT, "/api/cod-order", { items, customer: customer(phone), otp: { id: otp.id, code } });
    const wrong = await order("000000");
    assert.equal(wrong.status, 400);
    assert.equal(wrong.code, "otp_wrong");
    assert.equal(orders.size, before);

    const placed = await order(sms.var1);
    assert.equal(placed.status, 200);
    assert.equal(meta(orders.get(placed.orderId), "_sba_phone_verified"), "yes");
    const again = await order(sms.var1);
    assert.equal(again.orderId, placed.orderId, "a repeat gets the same order");
    assert.equal(orders.size, before + 1);

    assert.ok(await until(() => textsFor("confirmed").length));
    const done = textsFor("confirmed");
    assert.equal(done.length, 1);
    assert.deepEqual([done[0].var1, done[0].var2], [String(placed.orderNumber), "591"]);
    assert.equal(meta(orders.get(placed.orderId), "_sba_sms_sent"), "confirmed");
  });

  test("two taps at once place one order", async () => {
    const phone = "9822222223";
    const otp = await send(ON_PORT, "/api/cod-otp", { items, phone });
    const before = orders.size;
    const go = () => send(ON_PORT, "/api/cod-order", { items, customer: customer(phone), otp: { id: otp.id, code: textsFor("codOtp")[0].var1 } });
    await Promise.all([go(), go()]);
    assert.equal(orders.size, before + 1);
  });

  test("the code still works after WooCommerce fails once", async () => {
    const phone = "9822222224";
    const otp = await send(ON_PORT, "/api/cod-otp", { items, phone });
    const go = () => send(ON_PORT, "/api/cod-order", { items, customer: customer(phone), otp: { id: otp.id, code: textsFor("codOtp")[0].var1 } });
    failOrders = true;
    assert.equal((await go()).status, 500);
    failOrders = false;
    assert.equal((await go()).status, 200);
  });

  for (const mode of ["refuse", "hang-up"]) {
    test(`MSG91 down (${mode}): the order goes through, marked not verified`, async () => {
      msg91 = mode;
      const phone = mode === "refuse" ? "9833333331" : "9833333332";
      assert.equal((await send(ON_PORT, "/api/cod-otp", { items, phone })).required, false);
      const out = await send(ON_PORT, "/api/cod-order", { items, customer: customer(phone) });
      assert.equal(out.status, 200);
      assert.equal(meta(orders.get(out.orderId), "_sba_phone_verified"), "no");
    });
  }
});

describe("the code itself", () => {
  const phone = "9844444444";
  const t0 = Date.UTC(2026, 11, 16, 10);
  // Only codes: an order message from an earlier test can still be landing.
  const codes = () => textsFor("codOtp");
  const lastCode = () => codes().at(-1).var1;

  test("expires after ten minutes", async () => {
    const otp = await requestOtp({ phone, amount: 500 }, t0);
    assert.equal(checkOtp({ id: otp.id, code: lastCode() }, phone, t0 + 9 * 60000).verified, true);
    assert.equal(checkOtp({ id: otp.id, code: lastCode() }, phone, t0 + 10 * 60000).code, "otp_expired");
  });

  test("is only good for the number it was sent to", async () => {
    const otp = await requestOtp({ phone, amount: 500 }, t0);
    assert.equal(checkOtp({ id: otp.id, code: lastCode() }, "9855555555", t0).ok, false);
  });

  test("stops after five wrong tries, even for the right code", async () => {
    const otp = await requestOtp({ phone, amount: 500 }, t0);
    for (let i = 0; i < 5; i += 1) assert.equal(checkOtp({ id: otp.id, code: "1" }, phone, t0).code, "otp_wrong");
    assert.equal(checkOtp({ id: otp.id, code: lastCode() }, phone, t0).code, "otp_locked");
  });

  test("a second code keeps the first one good, then allows going without", async () => {
    const otp = await requestOtp({ phone, amount: 500 }, t0);
    const first = lastCode();
    assert.equal(otp.canSkip, false);
    assert.equal(checkOtp({ id: otp.id, skip: true }, phone, t0 + 60000).code, "otp_wait");

    await requestOtp({ id: otp.id, phone, amount: 500 }, t0 + 5000);
    assert.equal(codes().length, 1, "nothing is sent again within 30 seconds");

    const second = await requestOtp({ id: otp.id, phone, amount: 500 }, t0 + 31000);
    assert.equal(second.id, otp.id);
    assert.equal(second.canSkip, true);
    assert.equal(codes().length, 2);
    assert.equal(checkOtp({ id: otp.id, code: first }, phone, t0 + 32000).verified, true);
    assert.equal(checkOtp({ id: otp.id, skip: true }, phone, t0 + 40000).code, "otp_wait");
    assert.deepEqual(checkOtp({ id: otp.id, skip: true }, phone, t0 + 62000).verified, false);
  });

  test("three codes an hour for one number", async () => {
    for (let i = 0; i < 3; i += 1) assert.ok(await requestOtp({ phone, amount: 500 }, t0 + i * 60000));
    assert.equal(await requestOtp({ phone, amount: 500 }, t0 + 200000), null);
    assert.equal(texts.length, 3);
    assert.ok(await requestOtp({ phone, amount: 500 }, t0 + 62 * 60000));
  });
});

describe("order messages", () => {
  const login = async () => (await send(ON_PORT, "/api/admin/login", { username: "tester", password: "pw" })).token;
  const place = async (phone) => {
    const out = await send(ON_PORT, "/api/cod-order", { items, customer: customer(phone) });
    assert.ok(await until(() => textsFor("confirmed").some((t) => t.mobiles.endsWith(phone))));
    return out.orderId;
  };

  test("shipped and delivered go out once each", async () => {
    const token = await login();
    const id = await place("9866666661");
    const set = (status) => send(ON_PORT, `/api/admin/orders/${id}`, { status }, { token, method: "PATCH" });
    await set("shipped");
    assert.ok(await until(() => textsFor("shipped").length === 1));
    assert.equal(textsFor("shipped")[0].var2, `https://sbayurveda.com/track-order?order=${id}`);
    await set("shipped");
    await set("delivered");
    assert.ok(await until(() => textsFor("delivered").length === 1));
    assert.equal(textsFor("shipped").length, 1);
    assert.equal(meta(orders.get(id), "_sba_sms_sent"), "confirmed,shipped,delivered");
  });

  test("delayed is sent by hand, once, with whole days", async () => {
    const token = await login();
    const id = await place("9866666662");
    const delay = (days) => send(ON_PORT, `/api/admin/orders/${id}/sms/delayed`, { days }, { token });
    assert.equal((await delay("2.5")).status, 400);
    assert.deepEqual((await delay(3)).order.smsSent, ["confirmed", "delayed"]);
    assert.equal(textsFor("delayed")[0].var2, "3");
    assert.equal((await delay(3)).status, 409);
  });

  test("a refused message does not read as sent, and leaves a note", async () => {
    const token = await login();
    const id = await place("9866666663");
    msg91 = "refuse";
    const out = await send(ON_PORT, `/api/admin/orders/${id}/sms/delayed`, { days: 2 }, { token });
    assert.equal(out.status, 502);
    assert.match(out.error, /IP not whitelisted/);
    assert.equal(meta(orders.get(id), "_sba_sms_sent"), "confirmed");
    assert.match(notes.at(-1), /delayed.*not sent/);
    msg91 = "ok";
    assert.equal((await send(ON_PORT, `/api/admin/orders/${id}/sms/delayed`, { days: 2 }, { token })).status, 200);
  });

  test("a failure never escapes into the order that caused it", async () => {
    const broken = { load: async () => { throw new Error("down"); } };
    assert.equal(await orderSms(1, "shipped", broken), false);
    assert.equal(await orderSms(1, "completed", broken), false);
  });

  test("who is left alone", () => {
    const order = { number: "7", status: "shipped", smsSent: [], billing: { phone: "+91 98666 66666" }, dateCreated: new Date().toISOString() };
    assert.equal(reasonToSkip(order, "shipped"), "");
    assert.match(reasonToSkip({ ...order, dateCreated: "2026-01-01T00:00:00" }, "shipped", Date.UTC(2026, 11, 16)), /30 days/);
    assert.match(reasonToSkip({ ...order, status: "cancelled" }, "shipped"), /cancelled/);
    assert.match(reasonToSkip({ ...order, billing: { phone: "12345" } }, "shipped"), /mobile/);
    assert.equal(mobile("0091-9866666666"), "9866666666");
    assert.equal(mobile("1234567890"), "");
  });
});

test("the admin SMS routes need a sign-in", async () => {
  for (const [path, method] of [["status", "GET"], ["server-ip", "GET"], ["test", "POST"]]) {
    const res = await fetch(`http://127.0.0.1:${ON_PORT}/api/admin/sms/${path}`, { method });
    assert.equal(res.status, 401, path);
  }
  assert.equal(texts.length, 0);
});
