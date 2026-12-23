// Asking past customers, once, whether they want offers by email.
//
// They bought before checkout had an "Email me offers" box, so none of them has
// said yes, and promotional mail needs that yes. Each gets one email with a
// link to a page on the shop where they choose. The link alone records
// nothing: mail scanners open every link in a message, so only pressing the
// button on the page counts.
//
// The answer is written onto the customer's latest order, the same place the
// checkout box writes it, so one list holds every yes and when it was given.

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { emailAddress } from "./mailer.js";

const FILE = path.join(process.env.STORE_DIR || path.join(os.tmpdir(), "sba-store"), "offers-consent-asked.json");
const API = process.env.MSG91_BASE_URL || "https://control.msg91.com";
export const SENDER = { name: "SB Ayurveda", email: "offers@mail.sbayurveda.com" };
export const SENDING_DOMAIN = "mail.sbayurveda.com";
const BATCH = 50;
export const PREVIEW_ORDER = 0;

// Orders that never became a purchase: no reason to have the address.
const NOT_A_PURCHASE = new Set(["failed", "trash", "checkout-draft", "pending"]);

const secret = () => process.env.ACCOUNT_SECRET || process.env.WC_CONSUMER_SECRET || "";

export function consentToken(orderId) {
  return crypto.createHmac("sha256", secret()).update(`offers-consent:${orderId}`).digest("base64url").slice(0, 24);
}

export function checkConsentToken(orderId, token) {
  const id = String(orderId ?? "");
  if (!/^\d{1,10}$/.test(id) || typeof token !== "string" || token.length !== 24 || !secret()) return false;
  const want = Buffer.from(consentToken(id));
  const got = Buffer.from(token);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

export function consentLink(siteUrl, orderId) {
  return `${siteUrl.replace(/\/$/, "")}/email-offers?o=${orderId}&t=${consentToken(orderId)}`;
}

const firstName = (o) => String(o.billing?.first_name || "").trim().split(/\s+/)[0].slice(0, 30);

/**
 * Who to ask: one row per email address, on its latest real order. Anyone who
 * has already answered (here or at checkout) is left out.
 */
export function audience(orders = []) {
  const answered = new Set();
  const latest = new Map();
  for (const o of orders) {
    const email = emailAddress(o.billing?.email);
    if (!email) continue;
    if (o.offersOptIn === "yes" || o.offersOptIn === "no") answered.add(email);
    if (NOT_A_PURCHASE.has(o.status)) continue;
    const seen = latest.get(email);
    if (!seen || String(o.dateCreated) > String(seen.dateCreated)) latest.set(email, o);
  }
  return [...latest.entries()]
    .filter(([email]) => !answered.has(email))
    .map(([email, o]) => ({ email, name: firstName(o), orderId: o.id }));
}

function read(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

async function msg91Send(body) {
  const res = await fetch(`${API}/api/v5/email/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", authkey: process.env.MSG91_AUTH_KEY || "" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.hasError || data.status === "fail") {
    throw new Error(data.message || data.errors?.[0] || `MSG91 email refused (${res.status})`);
  }
  return data;
}

export function createConsentAsks({ file = FILE, send = msg91Send, now = () => new Date() } = {}) {
  const asked = read(file); // email -> ISO time the ask went out

  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(asked), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      console.error("offers-consent: could not save:", err.message);
    }
  }

  const waiting = (orders) => audience(orders).filter((r) => !asked[r.email]);

  function status(orders = []) {
    let yes = 0;
    let no = 0;
    const latestAnswer = new Map();
    for (const o of orders) {
      const email = emailAddress(o.billing?.email);
      if (!email || (o.offersOptIn !== "yes" && o.offersOptIn !== "no")) continue;
      const seen = latestAnswer.get(email);
      if (!seen || String(o.dateCreated) > String(seen.dateCreated)) latestAnswer.set(email, o);
    }
    for (const o of latestAnswer.values()) o.offersOptIn === "yes" ? yes++ : no++;
    return { asked: Object.keys(asked).filter((k) => !k.startsWith("__plan:")).length, waiting: waiting(orders).length, yes, no };
  }

  /**
   * Sends the ask to up to `limit` people not asked yet. A dry run sends
   * nothing and reports how many it would send.
   */
  async function sendAsks({ orders, templateId, siteUrl, limit, dryRun = true, testTo }) {
    let rows = waiting(orders).slice(0, Math.max(0, Math.min(Number(limit) || 0, 5000)));
    // A test goes to the address given, with a preview link (order 0) that
    // shows the page but saves nothing, and is not counted as asked.
    const test = testTo !== undefined;
    if (test) {
      const to = emailAddress(testTo);
      if (!to) throw Object.assign(new Error("That isn't an email address."), { status: 400 });
      rows = [{ email: to, name: "", orderId: PREVIEW_ORDER }];
    }
    if (dryRun) return { dryRun: true, wouldSend: rows.length, waiting: waiting(orders).length };
    if (!templateId) throw Object.assign(new Error("Choose the MSG91 template first."), { status: 400 });
    if (!process.env.MSG91_AUTH_KEY) throw Object.assign(new Error("MSG91 is not set up on the server."), { status: 400 });

    let sent = 0;
    const failures = [];
    for (let i = 0; i < rows.length; i += BATCH) {
      const batch = rows.slice(i, i + BATCH);
      try {
        await send({
          recipients: batch.map((r) => ({
            to: [{ email: r.email, name: r.name || r.email }],
            variables: { name: r.name || "there", link: consentLink(siteUrl, r.orderId) },
          })),
          from: SENDER,
          domain: SENDING_DOMAIN,
          template_id: templateId,
        });
        sent += batch.length;
        if (!test) {
          const at = now().toISOString();
          for (const r of batch) asked[r.email] = at;
          save();
        }
      } catch (err) {
        failures.push(err.message);
        break; // the same refusal would repeat for every batch after it
      }
    }
    return { dryRun: false, sent, failures, waiting: waiting(orders).length };
  }

  /**
   * One planned send: runs once, at or after `at`, but never more than
   * `graceMs` late, so a server that was down or restarted much later does
   * not surprise anyone. Done is remembered in the asked file.
   */
  async function runPlanned({ plan, orders, siteUrl, graceMs = 6 * 60 * 60 * 1000 }) {
    const key = `__plan:${plan.id}`;
    if (asked[key]) return { skipped: "already done" };
    const t = now().getTime();
    const at = Date.parse(plan.at);
    if (t < at) return { skipped: "not yet" };
    if (t > at + graceMs) return { skipped: "too late" };
    asked[key] = now().toISOString();
    save();
    const result = await sendAsks({ orders, templateId: plan.templateId, siteUrl, limit: plan.limit, dryRun: false });
    asked[key] = `${asked[key]} sent ${result.sent}${result.failures.length ? ` failed: ${result.failures[0]}` : ""}`;
    save();
    return result;
  }

  const planState = (plan) => asked[`__plan:${plan.id}`] || "";

  return { status, sendAsks, waiting, runPlanned, planState };
}

// The send the shop owner approved on 23 Dec 2026: everyone not yet asked,
// on 1 January when the month's 5,000 free emails start.
export const NEW_YEAR_ASK = {
  id: "2027-01-01-consent-ask",
  at: "2027-01-01T04:30:00.000Z", // 10:00 IST
  templateId: "offers_consent_ask",
  limit: 4900,
};
