// Two reminder texts, and what people buy together.
//
// Reorder: about four weeks after an order, when the customer has not ordered
// again, one SMS with a link that puts the same items back in their basket.
// Finish your order: someone typed their mobile number at checkout and did not
// order; an hour later, one SMS with a link back to that basket.
//
// Each is switched on by setting its MSG91 template id in Hostinger, once the
// operator has approved the wording; until then nothing is sent or kept. Both
// only go out in the daytime, once per person, and within a daily limit.
//
// The link carries product ids, never the order: anyone can guess an order
// number, and what someone bought for their health is theirs alone.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mobile, smsConfigured, sendSms, TRACK_LINK } from "./sms.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const IST = 5.5 * HOUR;

export const REORDER_AFTER_DAYS = 28; // from the order date: ~3-7 days to arrive, then ~3 weeks of use
const REORDER_WINDOW_DAYS = 10;       // orders older than this past the mark are left alone
const CHECKOUT_WAIT = HOUR;
const CHECKOUT_KEEP = DAY;
const PER_PHONE_GAP = 7 * DAY;        // at most one reminder of either kind per number per week
const DAILY_LIMIT = 100;
const MAX_ITEMS = 8;
const DONE = ["delivered", "completed"];
const BOUGHT = ["processing", "shipped", "delivered", "completed", "on-hold"];

const template = (name) => String(process.env[name] || "").trim();
export const reorderOn = () => smsConfigured() && Boolean(template("MSG91_REORDER_TEMPLATE"));
export const checkoutReminderOn = () => smsConfigured() && Boolean(template("MSG91_CHECKOUT_TEMPLATE"));

/** 10:00 to 20:00 in India. */
export function daytime(now = Date.now()) {
  const h = new Date(now + IST).getUTCHours();
  return h >= 10 && h < 20;
}

const phonesOf = (o) => [mobile(o.billing?.phone), mobile(o.shipping?.phone)].filter(Boolean);
const time = (o) => new Date(o.dateCreated).getTime();

/** "12x1.345x2": the basket in the link. Only whole, positive numbers. */
export function basketParam(items) {
  const seen = new Map();
  for (const i of items || []) {
    const id = Number(String(i.productId ?? i.id ?? "").replace(/^wc-/, ""));
    const qty = Math.min(Math.max(Math.round(Number(i.qty ?? i.quantity) || 1), 1), 20);
    if (Number.isInteger(id) && id > 0) seen.set(id, Math.min((seen.get(id) || 0) + qty, 20));
  }
  return [...seen].slice(0, MAX_ITEMS).map(([id, qty]) => `${id}x${qty}`).join(".");
}

export const linkFor = (items, campaign) =>
  `${TRACK_LINK}cart=${basketParam(items)}&utm_source=sms&utm_medium=sms&utm_campaign=${campaign}`;

/** Orders due a reorder text now, at most one per number, oldest first. */
export function dueForReorder(orders, now = Date.now()) {
  const latest = new Map(); // number -> newest order time of any kind
  for (const o of orders) {
    if (!BOUGHT.includes(o.status)) continue;
    for (const p of phonesOf(o)) latest.set(p, Math.max(latest.get(p) || 0, time(o)));
  }
  const due = [];
  const taken = new Set();
  const from = now - (REORDER_AFTER_DAYS + REORDER_WINDOW_DAYS) * DAY;
  const to = now - REORDER_AFTER_DAYS * DAY;
  for (const o of [...orders].sort((a, b) => time(a) - time(b))) {
    const phone = mobile(o.billing?.phone);
    if (!phone || taken.has(phone)) continue;
    if (!DONE.includes(o.status) || !(time(o) >= from && time(o) <= to)) continue;
    if (o.smsSent?.includes("reorder")) continue;
    if ((latest.get(phone) || 0) > time(o)) continue; // already ordered again
    if (!basketParam(o.lineItems)) continue;
    taken.add(phone);
    due.push(o);
  }
  return due;
}

// What was sent, and "Add all" taps, for the admin report: { at, kind }. Kept on
// disk beside the order copy so a restart doesn't zero the counts. No numbers.
const LOG_FILE = path.join(process.env.STORE_DIR || path.join(os.tmpdir(), "sba-store"), "reminder-log.json");
const LOG_MAX = 20000;
export const KINDS = ["reorder", "checkout_reminder", "together_add"];

function readLog(file) {
  try {
    const rows = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(rows) ? rows.filter((e) => KINDS.includes(e?.kind) && Number.isFinite(e.at)) : [];
  } catch {
    return [];
  }
}

export function createLog(file = LOG_FILE) {
  const rows = readLog(file);
  return {
    rows,
    add(kind, at = Date.now()) {
      if (!KINDS.includes(kind)) return;
      rows.push({ at, kind });
      if (rows.length > LOG_MAX) rows.splice(0, rows.length - LOG_MAX);
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch (err) {
        console.error(`reminders: could not save the log: ${err.message}`);
      }
    },
  };
}

export function createReminders({ wc, orders, syncedAt = () => Date.now(), log = createLog() }) {
  const started = new Map(); // phone -> { at, items }
  const lastSent = new Map(); // phone -> time
  let day = "";
  let sentToday = 0;

  const budget = (now) => {
    const today = new Date(now + IST).toISOString().slice(0, 10);
    if (today !== day) { day = today; sentToday = 0; }
    return sentToday < DAILY_LIMIT;
  };
  const recent = (phone, now) => now - (lastSent.get(phone) || 0) < PER_PHONE_GAP;

  /** The website reports a number typed at checkout, with the basket. */
  function checkoutStarted({ phone, items } = {}, now = Date.now()) {
    if (!checkoutReminderOn()) return false;
    const to = mobile(phone);
    const basket = basketParam(items);
    if (!to || !basket) return false;
    if (started.size > 5000 && !started.has(to)) return false; // nothing here should grow without end
    started.set(to, { at: now, items });
    return true;
  }

  const orderedSince = (phone, since) =>
    orders().some((o) => time(o) >= since - 5 * 60 * 1000 && phonesOf(o).includes(phone));

  async function sweepCheckouts(now) {
    for (const [phone, s] of [...started]) {
      if (now - s.at > CHECKOUT_KEEP || orderedSince(phone, s.at)) { started.delete(phone); continue; }
      if (now - s.at < CHECKOUT_WAIT || !daytime(now) || !budget(now)) continue;
      // Only once the order copy has been refreshed since the wait ended, so an
      // order placed in the last minutes is known about before anyone is texted.
      if (syncedAt() < s.at + CHECKOUT_WAIT) continue;
      started.delete(phone);
      if (recent(phone, now)) continue;
      lastSent.set(phone, now);
      sentToday += 1;
      try {
        await sendSmsWith("MSG91_CHECKOUT_TEMPLATE", phone, [linkFor(s.items, "checkout_reminder")]);
        log.add("checkout_reminder", now);
        console.log(`reminders: finish-your-order SMS sent to ******${phone.slice(-4)}`);
      } catch (err) {
        console.error(`reminders: finish-your-order SMS failed: ${err.message}`);
      }
    }
  }

  async function sweepReorders(now) {
    for (const o of dueForReorder(orders(), now)) {
      if (!daytime(now) || !budget(now)) return;
      const phone = mobile(o.billing.phone);
      if (recent(phone, now)) continue;
      // Marked first, as with the order messages: a failure costs one text, never a repeat.
      const fresh = await wc.load(o.id).catch(() => null);
      if (!fresh || fresh.smsSent?.includes("reorder")) continue;
      await wc.save(o.id, { smsSent: [...(fresh.smsSent || []), "reorder"] });
      lastSent.set(phone, now);
      sentToday += 1;
      try {
        await sendSmsWith("MSG91_REORDER_TEMPLATE", phone, [linkFor(fresh.lineItems, "reorder")]);
        log.add("reorder", now);
        await wc.note(o.id, "Reorder reminder SMS sent.").catch(() => {});
      } catch (err) {
        await wc.note(o.id, `Reorder reminder SMS not sent. ${err.message}`).catch(() => {});
      }
    }
  }

  let running = false;
  async function sweep(now = Date.now()) {
    if (running) return;
    running = true;
    try {
      if (checkoutReminderOn()) await sweepCheckouts(now);
      else started.clear();
      if (reorderOn()) await sweepReorders(now);
    } catch (err) {
      console.error(`reminders: ${err.message}`);
    } finally {
      running = false;
    }
  }

  return { checkoutStarted, sweep, log, _state: { started, lastSent } };
}

// The template id is read when sending, so a change in Hostinger needs no deploy.
async function sendSmsWith(envName, phone, vars) {
  const id = template(envName);
  if (!id) throw new Error("template not set");
  return sendSms({ templateId: id }, phone, vars);
}

// --- bought together ---------------------------------------------------------

const MIN_TOGETHER = 3; // a pair seen fewer times could point at one person's basket

/** For each product, the products most often in the same order, best first. */
export function boughtTogether(orders, { top = 3 } = {}) {
  const pairs = new Map();
  for (const o of orders) {
    if (!BOUGHT.includes(o.status)) continue;
    const ids = [...new Set((o.lineItems || []).map((i) => Number(i.productId)).filter((n) => n > 0))];
    if (ids.length < 2 || ids.length > 12) continue;
    for (const a of ids) {
      const row = pairs.get(a) || new Map();
      for (const b of ids) if (a !== b) row.set(b, (row.get(b) || 0) + 1);
      pairs.set(a, row);
    }
  }
  const out = {};
  for (const [a, row] of pairs) {
    const best = [...row].filter(([, n]) => n >= MIN_TOGETHER).sort((x, y) => y[1] - x[1] || x[0] - y[0]).slice(0, top).map(([b]) => b);
    if (best.length) out[a] = best;
  }
  return out;
}

// --- the admin report -------------------------------------------------------

const IST_DAY = (ms) => new Date(ms + IST).toISOString().slice(0, 10);
const NOT_SALES = ["cancelled", "failed", "trash", "refunded", "checkout-draft", "pending"];

/**
 * For a range of India days: texts sent and orders that came from each link,
 * "Add all" taps, and how many orders were paid online (the "Save Rs 36" label).
 * An order counts for a campaign when its customer arrived through that link.
 */
export function reminderReport(orders, events, { from, to }) {
  const inRange = (d) => d >= from && d <= to;
  const blank = () => ({ texts: 0, orders: 0, value: 0, online: 0 });
  const out = { reorder: blank(), checkout_reminder: blank(), together: { taps: 0 }, payment: { orders: 0, online: 0 }, ads: { orders: 0, value: 0, cancelled: 0 } };
  const rows = [];
  for (const e of events) {
    if (!inRange(IST_DAY(e.at))) continue;
    if (e.kind === "together_add") out.together.taps += 1;
    else out[e.kind].texts += 1;
  }
  for (const o of orders) {
    const d = String(o.dateCreated || "").slice(0, 10);
    if (!inRange(d)) continue;
    if (NOT_SALES.includes(o.status)) {
      if (o.adClick && ["cancelled", "refunded"].includes(o.status)) out.ads.cancelled += 1;
      continue;
    }
    if (o.adClick) {
      out.ads.orders += 1;
      out.ads.value += Number(o.total) || 0;
    }
    const online = o.paymentMethod !== "cod";
    out.payment.orders += 1;
    if (online) out.payment.online += 1;
    const c = out[o.utmCampaign];
    if (!c || o.utmCampaign === "together") continue;
    c.orders += 1;
    c.value += Number(o.total) || 0;
    if (online) c.online += 1;
    rows.push({
      id: o.id, number: o.number, campaign: o.utmCampaign, day: d, total: Number(o.total) || 0, online, status: o.status,
      name: `${o.billing?.first_name || ""} ${o.billing?.last_name || ""}`.trim(),
    });
  }
  return { ...out, rows: rows.sort((a, b) => b.day.localeCompare(a.day) || b.id - a.id).slice(0, 200) };
}
