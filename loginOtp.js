// The code that signs a customer in, by SMS or by email.
//
// Unlike the one for a COD order there is no way round it: no code, no entry.
// Kept in memory, so a restart costs whoever is signing in one more code.

import crypto from "crypto";
import { mobile, sendSms } from "./sms.js";
import { emailAddress, sendMail } from "./mailer.js";

const VALID_MS = 10 * 60 * 1000;
const GAP_MS = 30 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PER_HOUR = 3;
const MAX_WRONG = 5;
// Ceilings on what abuse could cost. The mailbox itself allows 100 a day.
const PER_DAY = { sms: 300, email: 90 };

const records = new Map(); // id -> record
const sentTo = new Map();  // destination -> times sent in the last hour
let day = { date: "", sms: 0, email: 0 };

const secret = crypto.randomBytes(32);
const hash = (id, code) => crypto.createHmac("sha256", secret).update(`${id}:${code}`).digest("hex");
const fail = (status, message) => Object.assign(new Error(message), { status });

/** "sms" or "email" and the cleaned-up address, or null if it is neither. */
export function destination(raw) {
  const v = String(raw || "").trim();
  if (v.includes("@")) {
    const email = emailAddress(v);
    return email ? { via: "email", to: email } : null;
  }
  if (!/^[+\d\s()-]{10,20}$/.test(v)) return null;
  const phone = mobile(v);
  return phone ? { via: "sms", to: phone } : null;
}

function takeSlot({ via, to }, now) {
  for (const [id, r] of records) if (now > r.expiresAt) records.delete(id);
  for (const [k, times] of sentTo) if (times.every((t) => now - t > HOUR_MS)) sentTo.delete(k);

  const date = new Date(now).toISOString().slice(0, 10);
  if (day.date !== date) day = { date, sms: 0, email: 0 };
  const recent = (sentTo.get(to) || []).filter((t) => now - t < HOUR_MS);
  if (recent.length && now - recent.at(-1) < GAP_MS) throw fail(429, "Please wait 30 seconds before asking for another code.");
  if (recent.length >= PER_HOUR) throw fail(429, "Too many codes for now. Please try again in an hour, or call us.");
  if (day[via] >= PER_DAY[via]) {
    throw fail(503, via === "email"
      ? "We can't send any more email codes today. Please use your mobile number."
      : "We can't send any more SMS codes today. Please call us.");
  }
  day[via] += 1;
  sentTo.set(to, [...recent, now]);
}

/**
 * Sends a code and returns `{ id, resendIn }`. `grants` is what a right answer
 * proves: `{ phone }` or `{ email }`.
 */
export async function sendLoginOtp(dest, now = Date.now()) {
  takeSlot(dest, now);
  const id = crypto.randomUUID();
  const code = String(crypto.randomInt(100000, 1000000));
  try {
    if (dest.via === "sms") await sendSms("loginOtp", dest.to, [code]);
    else {
      await sendMail({
        to: dest.to,
        subject: `${code} is your SB Ayurveda sign-in code`,
        text: `${code} is your code to sign in to SB Ayurveda.\n\nIt is valid for 10 minutes. Do not share it with anyone. We will never ask you for it.\n\nIf you did not ask for this, you can ignore this email.\n\nSB Ayurveda\nhttps://sbayurveda.com\n`,
      });
    }
  } catch (err) {
    console.error(`login-otp: ${dest.via} not sent: ${err.message}`);
    throw fail(502, dest.via === "sms"
      ? "We couldn't send the SMS just now. Please try again, or use your email."
      : "We couldn't send the email just now. Please try again, or use your mobile number.");
  }
  records.set(id, {
    code: hash(id, code),
    grants: dest.via === "sms" ? { phone: dest.to } : { email: dest.to },
    expiresAt: now + VALID_MS,
    wrong: 0,
  });
  return { id, resendIn: GAP_MS / 1000 };
}

/** What the code proves. Works once. Throws with the reason when it is wrong. */
export function checkLoginOtp(id, code, now = Date.now()) {
  const r = records.get(String(id || ""));
  if (!r || now >= r.expiresAt) throw fail(400, "This code has expired. Please get a new one.");
  if (r.wrong >= MAX_WRONG) throw fail(400, "Too many wrong codes. Please get a new one.");
  if (r.code !== hash(String(id), String(code || "").trim())) {
    r.wrong += 1;
    throw fail(400, "That code is not right. Please check it and try again.");
  }
  records.delete(String(id));
  return r.grants;
}

// Test seam.
export function _reset() {
  records.clear();
  sentTo.clear();
  day = { date: "", sms: 0, email: 0 };
}
