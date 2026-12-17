// Confirms that a cash-on-delivery order comes from someone holding the phone
// number on it.
//
// The order always has a way through. MSG91 accepting a message does not mean
// it arrived, and a fault at the operator would otherwise stop every COD order
// with nothing looking broken from here. So when no code can be sent, or a
// second one has not arrived either, the order is placed and marked "phone not
// verified" for someone to call before dispatch.
//
// Kept in memory: a restart costs whoever is mid-checkout one more code.

import crypto from "crypto";
import { mobile, sendSms } from "./sms.js";

const VALID_MS = 10 * 60 * 1000; // the message itself promises ten minutes
const GAP_MS = 30 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PER_PHONE_PER_HOUR = 3;    // also stops this being used to pester someone
const PER_DAY = 300;             // a ceiling on what abuse could cost
const MAX_WRONG = 5;

const records = new Map();  // id -> record
const sentTo = new Map();   // phone -> times sent in the last hour
let day = { date: "", count: 0 };

const secret = crypto.randomBytes(32);
const hash = (id, code) => crypto.createHmac("sha256", secret).update(`${id}:${code}`).digest("hex");

function sweep(now) {
  for (const [id, r] of records) if (now > r.expiresAt + HOUR_MS) records.delete(id);
  for (const [phone, times] of sentTo) if (times.every((t) => now - t > HOUR_MS)) sentTo.delete(phone);
}

function takeSlot(phone, now) {
  const date = new Date(now).toISOString().slice(0, 10);
  if (day.date !== date) day = { date, count: 0 };
  const recent = (sentTo.get(phone) || []).filter((t) => now - t < HOUR_MS);
  if (recent.length >= PER_PHONE_PER_HOUR || day.count >= PER_DAY) return false;
  day.count += 1;
  sentTo.set(phone, [...recent, now]);
  return true;
}

// What the checkout needs. `canSkip` counts once `resendIn` has run out.
const view = (r, now) => ({
  id: r.id,
  resendIn: Math.max(0, Math.ceil((r.sentAt + GAP_MS - now) / 1000)),
  canSkip: r.canSkip,
});

/** The record for a code still in use on this phone, or null. */
export function liveOtp(id, phone, now = Date.now()) {
  const r = records.get(String(id || ""));
  return r && r.phone === mobile(phone) && now < r.expiresAt ? r : null;
}

/**
 * Sends a code, or another one for the same `id`. Returns null when none could
 * be sent, which means the order should go ahead without it.
 */
export async function requestOtp({ id, phone, amount }, now = Date.now()) {
  sweep(now);
  const to = mobile(phone);
  if (!to) return null;

  let r = liveOtp(id, to, now);
  if (r && now - r.sentAt < GAP_MS) return view(r, now);

  const first = !r;
  if (first) r = { id: crypto.randomUUID(), phone: to, amount: Math.round(amount), codes: [], sends: 0, canSkip: false };
  if (!takeSlot(to, now)) {
    if (first) return null;
    r.canSkip = true;
    return view(r, now);
  }

  const code = String(crypto.randomInt(100000, 1000000));
  if (!first) r.sentAt = now; // a second click must not send twice while this one is in the air
  try {
    await sendSms("codOtp", to, [code, r.amount]);
  } catch (err) {
    console.error(`cod-otp: not sent: ${err.message}`);
    if (first) return null;
    r.canSkip = true;
    return view(r, now);
  }
  // Earlier codes stay good: texts can arrive late and out of order.
  r.codes.push(hash(r.id, code));
  r.sends += 1;
  r.sentAt = now;
  r.expiresAt = now + VALID_MS;
  r.wrong = 0;
  r.canSkip = r.canSkip || r.sends >= 2;
  records.set(r.id, r);
  return view(r, now);
}

const refuse = (code, error) => ({ ok: false, code, error });

/**
 * Checks what came with the order: `{ id, code }`, `{ id, skip: true }`, or
 * nothing at all.
 *
 * Nothing is accepted, as unverified. It is what a checkout page opened before
 * this existed sends, and what the page sends when no code could be sent.
 */
export function checkOtp(otp, phone, now = Date.now()) {
  if (!otp?.id) return { ok: true, verified: false };
  const r = records.get(String(otp.id));
  if (!r || r.phone !== mobile(phone)) {
    return otp.skip ? { ok: true, verified: false } : refuse("otp_expired", "This code has expired. Please get a new one.");
  }
  // The first answer was lost on the way back; this is the same order again.
  if (r.order) return { ok: true, record: r, order: r.order };
  if (r.busy) return refuse("otp_busy", "Your order is already being placed. Please wait a moment.");

  if (otp.skip) {
    if (r.canSkip && now - r.sentAt >= GAP_MS) return { ok: true, verified: false, record: r };
    return refuse("otp_wait", "Please wait a little longer for the code.");
  }
  if (now >= r.expiresAt) return refuse("otp_expired", "This code has expired. Please get a new one.");
  if (r.wrong >= MAX_WRONG) return refuse("otp_locked", "Too many wrong codes. Please get a new one.");
  if (!r.codes.includes(hash(r.id, String(otp.code || "").trim()))) {
    r.wrong += 1;
    return refuse("otp_wrong", "That code is not right. Please check the SMS and try again.");
  }
  return { ok: true, verified: true, record: r };
}

// Test seam.
export function _reset() {
  records.clear();
  sentTo.clear();
  day = { date: "", count: 0 };
}
