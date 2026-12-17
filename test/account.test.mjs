// Customer sign-in end to end, against a pretend MSG91, mail server, Razorpay
// and WooCommerce. No message leaves this machine.

import { test, before, after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const [WC, MSG, SMTP, RZP, ON, OFF] = [4751, 4752, 4753, 4756, 4757, 4758];
Object.assign(process.env, {
  MSG91_BASE_URL: `http://127.0.0.1:${MSG}`, MSG91_AUTH_KEY: "k", WC_CONSUMER_SECRET: "cs", ACCOUNT_LOGIN: "on",
  MAIL_HOST: "127.0.0.1", MAIL_PORT: String(SMTP), MAIL_USER: "noreply@sbayurveda.com", MAIL_PASS: "pw",
});
const { ordersFor, accountView, makeToken, readToken, SESSION_MS } = await import("../account.js");
const { destination, sendLoginOtp, checkLoginOtp, _reset } = await import("../loginOtp.js");
const { emailAddress } = await import("../mailer.js");
const { TEMPLATES } = await import("../sms.js");

const [ME, FRIEND, OTHER] = ["9800000001", "9800000002", "9800000003"];
const MAIL = "me@example.com";
const orders = new Map();
const texts = [];
const mails = [];
let smtpMode = "ok"; // ok | refuse
let dir;
const servers = [];
const fakes = [];

const body = (req) => new Promise((ok) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => ok(JSON.parse(s || "{}"))); });
const reply = (res, data, status = 200) => { res.writeHead(status, { "content-type": "application/json", "x-wp-totalpages": "1" }); res.end(JSON.stringify(data)); };
const until = async (check) => { for (let i = 0; i < 60; i += 1) { if (await check()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
const meta = (o, key) => o.meta_data.find((m) => m.key === key)?.value;

let nextId = 9001;
function addOrder({ phone = ME, email = MAIL, verified, address = "House 12", ...rest } = {}) {
  const id = nextId++;
  const a = { first_name: "Asha", last_name: "Test", address_1: address, city: "K", state: "Haryana", postcode: "136118", phone, email };
  const o = {
    id, number: String(id), status: "processing", total: "900.00", date_created: new Date(Date.now() - (20000 - id) * 1000).toISOString(),
    payment_method: "razorpay", payment_method_title: "Razorpay", billing: a, shipping: a,
    line_items: [{ id: 1, product_id: 1, name: "Chyawanprash", quantity: 2, total: "900.00" }],
    meta_data: verified ? [{ key: "_sba_phone_verified", value: "yes" }] : [], ...rest,
  };
  orders.set(id, o);
  return o;
}

function startFakes() {
  fakes.push(http.createServer(async (req, res) => {
    const b = await body(req);
    texts.push({ template: b.template_id, ...b.recipients[0] });
    reply(res, { type: "success", message: "1" });
  }).listen(MSG));

  fakes.push(http.createServer(async (req, res) => {
    await body(req);
    reply(res, { id: `order_${crypto.randomBytes(6).toString("hex")}` });
  }).listen(RZP));

  fakes.push(net.createServer((sock) => {
    let data = null; let buf = ""; const said = [];
    sock.on("error", () => {});
    sock.write("220-hello\r\n220 ready\r\n");
    sock.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data !== null) {
          if (line === ".") { mails.push({ said: [...said], data }); data = null; sock.write("250 queued\r\n"); } else data += `${line}\n`;
          continue;
        }
        said.push(line);
        if (line.startsWith("EHLO")) sock.write("250-x\r\n250 AUTH LOGIN\r\n");
        else if (line === "AUTH LOGIN") sock.write("334 VXNlcm5hbWU6\r\n");
        else if (said.at(-2) === "AUTH LOGIN") sock.write("334 UGFzc3dvcmQ6\r\n");
        else if (said.at(-3) === "AUTH LOGIN") sock.write(smtpMode === "refuse" ? "535 bad password\r\n" : "235 ok\r\n");
        else if (line === "DATA") { data = ""; sock.write("354 go\r\n"); }
        else if (line === "QUIT") sock.end("221 bye\r\n");
        else sock.write("250 ok\r\n");
      }
    });
  }).listen(SMTP));

  fakes.push(http.createServer(async (req, res) => {
    if (req.url.includes("/wc/store/v1/products")) {
      return reply(res, [{ id: 1, name: "Chyawanprash", is_purchasable: true, is_in_stock: true, prices: { price: "90000", regular_price: "90000" } }]);
    }
    const id = Number(req.url.match(/orders\/(\d+)/)?.[1]);
    if (/\/notes$/.test(req.url)) return reply(res, { id: 1 });
    if (req.method === "POST") {
      const b = await body(req);
      const n = nextId++;
      orders.set(n, { ...b, id: n, number: String(n), total: "936.00", date_created: new Date().toISOString(), line_items: b.line_items.map((l, i) => ({ ...l, id: i, name: "Chyawanprash", total: "900.00" })) });
      return reply(res, orders.get(n));
    }
    if (id) {
      const o = orders.get(id);
      if (!o) return reply(res, {}, 404);
      if (req.method === "PUT") for (const m of (await body(req)).meta_data || []) o.meta_data = [...o.meta_data.filter((x) => x.key !== m.key), m];
      return reply(res, o);
    }
    reply(res, req.url.includes("/orders?") ? [...orders.values()] : []);
  }).listen(WC));
}

async function startServer(port, env) {
  servers.push(spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env, PORT: String(port), RAZORPAY_KEY_ID: "x", RAZORPAY_KEY_SECRET: "x", RAZORPAY_BASE_URL: `http://127.0.0.1:${RZP}`,
      WC_BASE_URL: `http://127.0.0.1:${WC}`, WC_CONSUMER_KEY: "ck", SMS_COD_OTP: "on", STORE_SYNC_MS: "300",
      PENDING_ORDER_DIR: join(dir, `p${port}`), STORE_DIR: join(dir, `s${port}`), ...env,
    },
    stdio: "ignore",
  }));
  assert.ok(await until(() => fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)), "server did not start");
}

// Each call comes from its own address, so the per-visitor limits stay out of
// the way. `jar` plays the browser's cookie store.
let ip = 0;
async function call(path, data, { jar = {}, port = ON, method = data === undefined ? "GET" : "POST", headers = {} } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, body: data === undefined ? undefined : JSON.stringify(data),
    headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.1.${(ip += 1) >> 8}.${ip & 255}`, ...(jar.cookie ? { Cookie: jar.cookie } : {}), ...headers },
  });
  const set = res.headers.get("set-cookie");
  if (set) { jar.raw = set; jar.cookie = set.split(";")[0]; }
  return { status: res.status, headers: res.headers, ...(await res.json()) };
}

const lastCode = (via) => (via === "sms"
  ? texts.findLast((t) => t.template === TEMPLATES.loginOtp).var1
  : /Subject: (\d{6})/.exec(mails.at(-1).data)[1]);

// Limits are per number, so every sign-in in a test uses a fresh server-side id.
async function signIn(to, extra = {}) {
  const jar = {};
  const sent = await call("/api/account/otp", { to });
  assert.equal(sent.status, 200, sent.error);
  const view = await call("/api/account/verify", { id: sent.id, code: lastCode(sent.via), ...extra }, { jar });
  assert.equal(view.status, 200, view.error);
  return { jar, view };
}
// Phone numbers that no other test uses.
let spare = 9700000000;
const newPhone = () => String(spare++);
const synced = (o) => until(async () => {
  const jar = { cookie: `sba_session=${makeToken({ phone: o.billing.phone })}` };
  const v = await call("/api/account", undefined, { jar });
  return v.unlinked + v.orders.length > 0;
});
const ids = (view) => view.orders.map((o) => o.id);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "sba-account-"));
  startFakes();
  await Promise.all([startServer(ON, {}), startServer(OFF, { ACCOUNT_LOGIN: "" })]);
});
after(() => {
  servers.forEach((s) => s.kill());
  fakes.forEach((f) => { f.closeAllConnections?.(); f.close(); });
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { smtpMode = "ok"; _reset(); });

describe("whose order is it", () => {
  const o = (n, phone, email, extra = {}) => ({ id: n, number: String(n), status: "processing", dateCreated: `2026-12-${n}`, billing: { phone, email }, lineItems: [], ...extra });

  test("a matching number alone shows nothing but a count", () => {
    const r = ordersFor([o(10, FRIEND, MAIL)], { phone: FRIEND });
    assert.equal(r.mine.length, 0);
    assert.equal(r.unlinked.length, 1);
    const view = accountView([o(10, FRIEND, MAIL)], { phone: FRIEND });
    assert.deepEqual([view.orders, view.addresses, view.email, view.unlinked], [[], [], "", 1]);
    assert.ok(!JSON.stringify(view).includes("me@"));
  });

  test("a COD order confirmed with its code belongs to that number", () => {
    assert.equal(ordersFor([o(10, ME, MAIL, { phoneVerified: "yes" })], { phone: ME }).mine.length, 1);
    assert.equal(ordersFor([o(10, ME, MAIL, { phoneVerified: "no" })], { phone: ME }).mine.length, 0);
    assert.equal(ordersFor([o(10, ME, MAIL, { phoneVerified: "yes" })], { email: MAIL }).mine.length, 0, "the phone proves nothing about the email");
  });

  test("one proved order brings in those with the same phone and email, and no others", () => {
    const list = [
      o(10, ME, MAIL, { owner: { phone: ME } }),
      o(11, ME, MAIL.toUpperCase()),
      o(12, ME, "someone@example.com"),
      o(13, OTHER, MAIL),
      o(14, `+91 ${ME}`, MAIL),
    ];
    const r = ordersFor(list, { phone: ME });
    assert.deepEqual(r.mine.map((x) => x.id), [10, 11, 14]);
    assert.deepEqual(r.unlinked.map((x) => x.id), [12]);
  });

  test("orders with no email are never joined together by that", () => {
    const r = ordersFor([o(10, ME, "", { owner: { phone: ME } }), o(11, ME, "")], { phone: ME });
    assert.deepEqual(r.mine.map((x) => x.id), [10]);
  });

  test("an empty session matches nothing", () => {
    const r = ordersFor([o(10, "", "", { phoneVerified: "yes" })], { phone: "", email: "" });
    assert.equal(r.mine.length + r.unlinked.length, 0);
  });
});

describe("the session", () => {
  test("is refused when changed, forged or past 90 days", () => {
    const t = makeToken({ phone: ME });
    assert.deepEqual(readToken(t), { phone: ME, email: "" });
    assert.equal(readToken(t, Date.now() + SESSION_MS + 1), null);
    const [p, sig] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ p: OTHER, x: Date.now() + 1e9 })).toString("base64url");
    for (const bad of [`${forged}.${sig}`, `${p}.`, p, "", "a.b", `${p}.${sig}x`]) assert.equal(readToken(bad), null);
  });
});

describe("the code", () => {
  test("reads a number or an email, and nothing else", () => {
    assert.deepEqual(destination("+91 98000 00001"), { via: "sms", to: ME });
    assert.deepEqual(destination(" Me@Example.com "), { via: "email", to: MAIL });
    for (const bad of ["", "12345", "1234567890", "me@", "a@b", "x98000000019", null]) assert.equal(destination(bad), null, String(bad));
    for (const bad of ["a@b.com\r\nRCPT TO:<x@y.com>", "a@b.com>", "a b@c.com", "<a@b.com"]) assert.equal(emailAddress(bad), "");
  });

  test("works once, stops after five wrong tries and after ten minutes", async () => {
    const a = await sendLoginOtp({ via: "sms", to: ME });
    const code = lastCode("sms");
    assert.deepEqual(checkLoginOtp(a.id, code), { phone: ME });
    assert.throws(() => checkLoginOtp(a.id, code), /expired/);
    const b = await sendLoginOtp({ via: "sms", to: FRIEND });
    for (let i = 0; i < 5; i += 1) assert.throws(() => checkLoginOtp(b.id, "000000"), /not right/);
    assert.throws(() => checkLoginOtp(b.id, lastCode("sms")), /Too many/);
    const c = await sendLoginOtp({ via: "sms", to: OTHER });
    assert.throws(() => checkLoginOtp(c.id, lastCode("sms"), Date.now() + 10 * 60 * 1000), /expired/);
  });

  test("is limited to one every 30 seconds and three an hour", async () => {
    const now = Date.now();
    const go = (s) => sendLoginOtp({ via: "sms", to: ME }, now + s * 1000);
    await go(0);
    await assert.rejects(go(10), /30 seconds/);
    await go(31); await go(62);
    await assert.rejects(go(100), /an hour/);
    await go(3700);
  });

  test("goes by email from the shop's mailbox", async () => {
    await sendLoginOtp({ via: "email", to: MAIL });
    const m = mails.at(-1);
    assert.ok(m.said.includes("MAIL FROM:<noreply@sbayurveda.com>") && m.said.includes(`RCPT TO:<${MAIL}>`));
    const text = Buffer.from(m.data.split("\n\n")[1], "base64").toString();
    assert.ok(text.startsWith(`${lastCode("email")} is your code`));
    // The mail server's goodbye arrives after we are done, and must be harmless.
    await new Promise((ok) => setTimeout(ok, 100));
  });

  test("a refused mailbox password is an error without the password in it", async () => {
    smtpMode = "refuse";
    const logged = [];
    const real = console.error; console.error = (m) => logged.push(m);
    try { await assert.rejects(sendLoginOtp({ via: "email", to: MAIL }), /couldn't send the email/); } finally { console.error = real; }
    assert.match(logged[0], /535/);
    assert.ok(!logged[0].includes(Buffer.from("pw").toString("base64")));
  });
});

describe("signing in", () => {
  test("a new number gets an empty account; the cookie is locked down", async () => {
    const { jar, view } = await signIn(newPhone());
    assert.deepEqual([view.signedIn, view.orders.length, view.unlinked], [true, 0, 0]);
    assert.match(jar.raw, /HttpOnly; SameSite=Lax/);
    assert.match(jar.raw, /Max-Age=7776000/);
    const again = await call("/api/account", undefined, { jar });
    assert.equal(again.signedIn, true);
    assert.match(again.headers.get("cache-control"), /no-store/);
    await call("/api/account/logout", {}, { jar });
    assert.equal((await call("/api/account", undefined, { jar })).signedIn, false);
  });

  test("behind https the cookie is secure", async () => {
    const jar = {};
    const sent = await call("/api/account/otp", { to: newPhone() });
    await call("/api/account/verify", { id: sent.id, code: lastCode("sms") }, { jar, headers: { "X-Forwarded-Proto": "https" } });
    assert.match(jar.raw, /; Secure/);
  });

  test("a COD customer sees confirmed orders, newest first, with the address", async () => {
    const phone = newPhone();
    const a = addOrder({ phone, verified: true });
    const b = addOrder({ phone, verified: true, address: "Flat 9" });
    await synced(b);
    const { view } = await signIn(phone);
    assert.deepEqual(ids(view), [b.number, a.number]);
    assert.deepEqual(view.addresses.map((x) => x.flatBuilding), ["Flat 9", "House 12"]);
    assert.deepEqual(view.orders[0].items, [{ productId: 1, name: "Chyawanprash", qty: 2, total: 900 }]);
  });

  test("someone else's order needs its number, and then stays", async () => {
    const phone = newPhone();
    const o = addOrder({ phone });
    const theirs = addOrder({ phone: newPhone(), email: "x@example.com" });
    await synced(o); await synced(theirs);
    const { jar, view } = await signIn(phone);
    assert.deepEqual([ids(view), view.unlinked], [[], 1]);
    assert.ok(!JSON.stringify(view).includes("House 12"));
    const wrong = await call("/api/account/claim", { orderNumber: theirs.number }, { jar });
    const none = await call("/api/account/claim", { orderNumber: "999999" }, { jar });
    assert.equal(wrong.status, 404);
    assert.equal(wrong.error, none.error, "a real order number looks like a made-up one");
    assert.equal(meta(theirs, "_sba_owner"), undefined);
    const ok = await call("/api/account/claim", { orderNumber: `#${o.number}` }, { jar });
    assert.deepEqual(ids(ok), [o.number]);
    assert.deepEqual(JSON.parse(meta(o, "_sba_owner")), { phone });
  });

  test("guessing order numbers is stopped", async () => {
    const { jar } = await signIn(newPhone());
    for (let i = 0; i < 10; i += 1) assert.equal((await call("/api/account/claim", { orderNumber: String(500 + i) }, { jar })).status, 404);
    assert.equal((await call("/api/account/claim", { orderNumber: "600" }, { jar })).status, 429);
  });

  test("orders this browser placed are linked without typing", async () => {
    const phone = newPhone();
    const o = addOrder({ phone });
    const theirs = addOrder({ phone: newPhone(), email: "y@example.com" });
    await synced(o); await synced(theirs);
    const { view } = await signIn(phone, { orders: [o.number, theirs.number] });
    assert.deepEqual(ids(view), [o.number]);
  });

  test("by email: the first time needs an order number, later only the code", async () => {
    const email = "first@example.com";
    const phone = newPhone();
    const o = addOrder({ phone, email, verified: true });
    await synced(o);
    const { jar, view } = await signIn(email);
    assert.deepEqual([ids(view), view.unlinked], [[], 1]);
    await call("/api/account/claim", { orderNumber: o.number }, { jar });
    const later = { cookie: `sba_session=${makeToken({ email })}` };
    const back = await call("/api/account", undefined, { jar: later });
    assert.deepEqual(ids(back), [o.number]);
    assert.equal(back.phone, phone);
    assert.equal(back.phoneProved, false);
  });

  test("not without signing in, and not from another website", async () => {
    assert.equal((await call("/api/account/claim", { orderNumber: "1" })).status, 401);
    const res = await fetch(`http://127.0.0.1:${ON}/api/account`, { headers: { Origin: "https://evil.example" } });
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  });
});

describe("ordering for someone else", () => {
  const customer = (phone, accountPhone) => ({
    name: "Ravi", email: "buyer@example.com", phone, accountPhone, flatBuilding: "1", area: "A", city: "K", state: "Haryana", pincode: "136118",
  });
  const items = [{ id: "wc-1", qty: 1 }];

  test("COD: code and messages to the buyer, the courier to the other number", async () => {
    const [door, mine] = [newPhone(), newPhone()];
    const otp = await call("/api/cod-otp", { items, phone: mine, deliveryPhone: door });
    assert.equal(otp.required, true);
    const t = texts.at(-1);
    assert.equal(t.mobiles, `91${mine}`);
    const jar = {};
    const placed = await call("/api/cod-order", { items, customer: customer(door, mine), otp: { id: otp.id, code: t.var1, keep: true } }, { jar });
    assert.equal(placed.status, 200, placed.error);
    assert.equal(placed.signedIn, true);
    const o = orders.get(placed.orderId);
    assert.deepEqual([o.billing.phone, o.shipping.phone, meta(o, "_sba_delivery_phone")], [mine, door, door]);
    let view;
    assert.ok(await until(async () => { view = await call("/api/account", undefined, { jar }); return view.orders.length === 1; }));
    assert.equal(view.addresses[0].phone, door);
    const friend = await call("/api/account", undefined, { jar: { cookie: `sba_session=${makeToken({ phone: door })}` } });
    assert.deepEqual([friend.orders.length, friend.unlinked], [0, 0], "the receiver learns nothing");
  });

  test("no tick, no sign-in; and nobody signed in is replaced", async () => {
    for (const [keep, cookie] of [[false, ""], [true, `sba_session=${makeToken({ phone: OTHER })}`]]) {
      const mine = newPhone();
      const otp = await call("/api/cod-otp", { items, phone: mine });
      const jar = { cookie };
      const r = await call("/api/cod-order", { items, customer: customer(mine), otp: { id: otp.id, code: texts.at(-1).var1, keep } }, { jar });
      assert.equal(r.status, 200, r.error);
      assert.equal(jar.raw, undefined);
    }
  });

  test("skipping the code never signs anyone in", async () => {
    const jar = {};
    const r = await call("/api/cod-order", { items, customer: customer(newPhone()), otp: { keep: true } }, { jar });
    assert.equal(r.status, 200);
    assert.equal(jar.raw, undefined);
  });

  test("an unusable account number is refused, for both ways of paying", async () => {
    for (const path of ["/api/cod-order", "/api/create-payment"]) {
      assert.equal((await call(path, { items, customer: customer(ME, "12345") })).status, 400);
    }
  });

  test("paid online while signed in, the order is theirs at once", async () => {
    const mine = newPhone();
    const jar = { cookie: `sba_session=${makeToken({ phone: mine })}` };
    const c = customer(newPhone(), mine);
    const pay = await call("/api/create-payment", { items, customer: c }, { jar });
    assert.equal(pay.status, 200, pay.error);
    const sig = crypto.createHmac("sha256", "x").update(`${pay.razorpayOrderId}|pay_1`).digest("hex");
    const done = await call("/api/verify-payment", { razorpay_order_id: pay.razorpayOrderId, razorpay_payment_id: "pay_1", razorpay_signature: sig, customer: c, items });
    assert.equal(done.status, 200, done.error);
    assert.deepEqual(JSON.parse(meta(orders.get(done.orderId), "_sba_owner")), { phone: mine });
  });
});

describe("switched off", () => {
  test("says so, sends nothing and leaves checkout alone", async () => {
    assert.deepEqual((({ on, emailOn, signedIn }) => ({ on, emailOn, signedIn }))(await call("/api/account", undefined, { port: OFF })), { on: false, emailOn: false, signedIn: false });
    const n = texts.length;
    assert.equal((await call("/api/account/otp", { to: ME }, { port: OFF })).status, 503);
    assert.equal(texts.length, n);
    const jar = { cookie: `sba_session=${makeToken({ phone: ME })}` };
    assert.equal((await call("/api/account", undefined, { port: OFF, jar })).signedIn, false);
  });
});
