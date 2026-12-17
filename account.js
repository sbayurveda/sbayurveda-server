// Customer accounts, without a customers table.
//
// An account is simply a phone number or email that someone has proved is
// theirs, and the orders that go with it. Everything is kept on the orders in
// WooCommerce, so there is nothing here to lose or to fall out of step.
//
// The care is all in which orders that is. The number typed at checkout may be
// a friend's who is only receiving the parcel, and an email may be mistyped, so
// matching contact details alone never shows an order to anyone. It takes one
// of:
//   - the code for that very order was entered on that phone (COD);
//   - it was placed while signed in with that number or email;
//   - its order number was given after signing in, which only the buyer has.
// One order proved also brings in the others with both the same phone and the
// same email, so a regular customer is asked once and not for every order.

import crypto from "crypto";
import { smsConfigured, mobile } from "./sms.js";
import { mailConfigured, emailAddress } from "./mailer.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const SESSION_MS = 90 * DAY_MS;
const COOKIE = "sba_session";

export const loginOn = () =>
  /^(on|true|yes|1)$/i.test(String(process.env.ACCOUNT_LOGIN || "").trim()) && smsConfigured() && Boolean(secret());
export const emailLoginOn = () => loginOn() && mailConfigured();

// --- the session -------------------------------------------------------------

// Its own value if set, else derived from a secret the server already has, so
// that switching sign-in on takes one setting and not two.
function secret() {
  const base = process.env.ACCOUNT_SECRET || process.env.WC_CONSUMER_SECRET;
  return base ? crypto.createHash("sha256").update(`sba-customer-session:${base}`).digest() : null;
}

const sign = (payload) => crypto.createHmac("sha256", secret()).update(payload).digest("base64url");

export function makeToken({ phone, email }, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ p: phone, e: email, x: now + SESSION_MS })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/** `{ phone, email }`, one of them set, or null. */
export function readToken(token, now = Date.now()) {
  const [payload, sig] = String(token || "").split(".");
  if (!payload || !sig || !secret()) return null;
  const good = Buffer.from(sign(payload));
  const given = Buffer.from(sig);
  if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) return null;
  try {
    const { p, e, x } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!(x > now) || (!p && !e)) return null;
    return { phone: p || "", email: e || "" };
  } catch {
    return null;
  }
}

export function sessionOf(req) {
  if (!loginOn()) return null;
  const pair = String(req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  return pair ? readToken(pair.slice(COOKIE.length + 1)) : null;
}

// Out of reach of any script on the page, and sent only from our own site.
export function setSession(req, res, session) {
  const value = session ? makeToken(session) : "";
  const age = session ? SESSION_MS / 1000 : 0;
  res.append("Set-Cookie",
    `${COOKIE}=${value}; Path=/api; Max-Age=${age}; HttpOnly; SameSite=Lax${req.secure ? "; Secure" : ""}`);
}

// --- whose order is it -------------------------------------------------------

const phoneOf = (o) => mobile(o.billing?.phone);
const emailOf = (o) => emailAddress(o.billing?.email);
const pairOf = (o) => (phoneOf(o) && emailOf(o) ? `${phoneOf(o)}|${emailOf(o)}` : "");
const HIDDEN = ["checkout-draft", "auto-draft", "trash"];

function proved(o, { phone, email }) {
  if (phone && (o.owner?.phone === phone || (o.phoneVerified === "yes" && phoneOf(o) === phone))) return true;
  return Boolean(email) && o.owner?.email === email;
}

const matches = (o, { phone, email }) => Boolean((phone && phoneOf(o) === phone) || (email && emailOf(o) === email));

/** `{ mine, unlinked }`: orders to show, and ones that need their number given. */
export function ordersFor(orders, session) {
  const live = orders.filter((o) => !HIDDEN.includes(o.status));
  const base = live.filter((o) => proved(o, session));
  const pairs = new Set(base.map(pairOf).filter(Boolean));
  const mine = live.filter((o) => proved(o, session) || pairs.has(pairOf(o)));
  const shown = new Set(mine);
  return { mine, unlinked: live.filter((o) => !shown.has(o) && matches(o, session)) };
}

/** The proof to store on an order for this session, or null if it isn't theirs. */
export function ownerMark(order, session) {
  if (!session) return null;
  const mark = { ...(order.owner || {}) };
  if (session.phone && phoneOf(order) === session.phone) mark.phone = session.phone;
  else if (session.email && emailOf(order) === session.email) mark.email = session.email;
  else return null;
  return mark;
}

// Order numbers run in sequence, so guessing has to be made hopeless.
const misses = new Map(); // identity -> { count, since }
const MAX_MISSES = 10;
const keyOf = (s) => s.phone || s.email;

export function mayClaim(session, now = Date.now()) {
  const m = misses.get(keyOf(session));
  return !m || now - m.since > DAY_MS || m.count < MAX_MISSES;
}
export function countMiss(session, now = Date.now()) {
  const m = misses.get(keyOf(session));
  if (!m || now - m.since > DAY_MS) misses.set(keyOf(session), { count: 1, since: now });
  else m.count += 1;
}

// --- what the customer sees --------------------------------------------------

const fullName = (a = {}) => [a.first_name, a.last_name].filter(Boolean).join(" ").trim();

function orderView(o) {
  const b = o.billing || {};
  return {
    id: String(o.number),
    date: o.dateCreated,
    status: o.status,
    total: o.total,
    totalTax: o.totalTax,
    shippingTotal: o.shippingTotal,
    feeTotal: (o.feeLines || []).reduce((sum, f) => sum + f.total, 0),
    payment: o.paymentMethod === "cod" ? "cod" : "online",
    paymentLabel: o.paymentMethodTitle,
    trackingUrl: o.trackingUrl,
    items: (o.lineItems || []).map((i) => ({ productId: i.productId, name: i.name, qty: i.qty, total: i.total })),
    billingState: b.state,
    billingAddress: { name: fullName(b), line: [b.address_1, b.city, b.state, b.postcode].filter(Boolean).join(", ") },
  };
}

function addressView(o) {
  const s = o.shipping?.address_1 ? o.shipping : o.billing || {};
  return {
    name: fullName(s),
    phone: mobile(s.phone) || phoneOf(o),
    flatBuilding: s.address_1 || "",
    area: s.address_2 || "",
    city: s.city || "",
    state: s.state || "",
    pincode: s.postcode || "",
  };
}

const MAX_ORDERS = 50;
const MAX_ADDRESSES = 3;

export function accountView(orders, session) {
  const { mine, unlinked } = ordersFor(orders, session);
  mine.sort((a, b) => String(b.dateCreated).localeCompare(String(a.dateCreated)));

  const addresses = new Map();
  for (const o of mine) {
    const a = addressView(o);
    const key = [a.name, a.phone, a.flatBuilding, a.pincode].join("|").toLowerCase();
    if (a.flatBuilding && a.pincode && !addresses.has(key)) addresses.set(key, a);
    if (addresses.size === MAX_ADDRESSES) break;
  }
  return {
    signedIn: true,
    phone: session.phone || (mine[0] ? phoneOf(mine[0]) : ""),
    phoneProved: Boolean(session.phone),
    email: session.email || (mine[0] ? emailOf(mine[0]) : ""),
    orders: mine.slice(0, MAX_ORDERS).map(orderView),
    addresses: [...addresses.values()],
    unlinked: unlinked.length,
  };
}

// Test seam.
export function _reset() {
  misses.clear();
}
