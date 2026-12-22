// Customer accounts, without a customers table.
//
// An account is simply a phone number or email that someone has proved is
// theirs, and the orders that go with it. Everything is kept on the orders in
// WooCommerce, so there is nothing here to lose or to fall out of step.
//
// Signing in takes a code sent to that number or address, and every order under
// it is then shown. Whoever holds it already gets those orders' SMS and emails,
// so this tells them nothing new. Someone ordering for another person can give
// their own number at checkout, and the order is filed under that one.

import crypto from "crypto";
import { smsConfigured, mobile } from "./sms.js";
import { mailConfigured, emailAddress } from "./mailer.js";
import { reasonNotPayable, onlineAmount } from "./payLink.js";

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
const HIDDEN = ["checkout-draft", "auto-draft", "trash"];

const isTheirs = (o, { phone, email }) => Boolean((phone && phoneOf(o) === phone) || (email && emailOf(o) === email));

export const ordersFor = (orders, session) =>
  orders.filter((o) => !HIDDEN.includes(o.status) && isTheirs(o, session));

// --- what the customer sees --------------------------------------------------

const fullName = (a = {}) => [a.first_name, a.last_name].filter(Boolean).join(" ").trim();

function orderView(o, payLinks) {
  const b = o.billing || {};
  const payOnline = payLinks && !reasonNotPayable(o) ? onlineAmount(o) : null;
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
    // A COD order that can still be paid online: the amount and what it saves.
    payOnline,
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

export function accountView(orders, session, { payLinks = false, profile = { name: "", addresses: [] } } = {}) {
  const mine = ordersFor(orders, session);
  mine.sort((a, b) => String(b.dateCreated).localeCompare(String(a.dateCreated)));

  // Saved addresses first, the default at the top, as checkout fills in the first.
  const saved = [...profile.addresses].sort((a, b) => Number(b.isDefault) - Number(a.isDefault)).map((a) => ({ ...a, saved: true }));
  const keyOf = (a) => [a.name, a.phone, a.flatBuilding, a.pincode].join("|").toLowerCase();
  const seen = new Set(saved.map(keyOf));
  const fromOrders = [];
  for (const o of mine) {
    if (fromOrders.length === MAX_ADDRESSES) break;
    const a = addressView(o);
    const key = keyOf(a);
    if (a.flatBuilding && a.pincode && !seen.has(key)) { seen.add(key); fromOrders.push(a); }
  }
  // Their own name: the one they saved, else the buyer's name on their latest
  // order placed from this number (orders for a friend carry the friend's name
  // only in the delivery address).
  const own = mine.find((o) => (session.phone ? phoneOf(o) === session.phone : emailOf(o) === session.email));
  return {
    signedIn: true,
    name: profile.name || (own ? fullName(own.billing) : ""),
    phone: session.phone || (mine[0] ? phoneOf(mine[0]) : ""),
    phoneProved: Boolean(session.phone),
    email: session.email || (mine[0] ? emailOf(mine[0]) : ""),
    orders: mine.slice(0, MAX_ORDERS).map((o) => orderView(o, payLinks)),
    addresses: [...saved, ...fromOrders],
  };
}
