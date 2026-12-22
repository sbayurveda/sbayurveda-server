// Lets a cash-on-delivery customer pay online before the parcel is booked.
//
// The danger in this is taking the money twice: once through the link and again
// at the door. So everything that touches one order's link runs one at a time,
// the link is cancelled before a courier is booked, and a payment that still
// gets through afterwards is never applied quietly. It is flagged for a person.
//
// What was paid is always read back from Razorpay, never taken from the caller.
// That makes the webhook, the customer's browser and the regular check all safe
// to act on, in any order and any number of times.

import crypto from "crypto";
import { payLinkSmsOn, sendSms, TRACK_LINK } from "./sms.js";

const on = (v) => /^(on|true|yes|1)$/i.test(String(v || "").trim());
const fail = (status, message) => Object.assign(new Error(message), { status });

// Read on each call rather than at import, so tests can flip it. Off stops new
// links only: one already sent must still be honoured when it is paid.
export const payLinksOn = () => on(process.env.COD_PAY_LINK);

const HOURS = 60 * 60 * 1000;
const LIFETIME_MS = 24 * HOURS;
const TIMEOUT_MS = 12000;
// A UPI payment already under way can land just after its link is cancelled.
const WATCH_AFTER_CLOSE_MS = 2 * HOURS;

/** The online price: the order without the fee charged for collecting cash. */
export function onlineAmount(order) {
  const fee = (order.feeLines || [])
    .filter((f) => /cash on delivery/i.test(f.name) && f.total > 0)
    .reduce((sum, f) => sum + f.total + f.totalTax, 0);
  const round = (n) => Math.round(n * 100) / 100;
  return { amount: round(order.total - fee), saving: round(fee) };
}

/** Why this order can't be paid by link any more, or "" if it can. */
export function reasonNotPayable(order) {
  if (order.isPaid) return "This order is already paid.";
  if (order.paymentMethod !== "cod") return "This is not a cash on delivery order.";
  if (order.trackingCode) return "The courier is already booked, so cash will be collected on delivery.";
  if (!["processing", "on-hold"].includes(order.status)) return `The order is "${order.status}", so it can't be paid online.`;
  return "";
}

// The code that goes in our own SMS link. Order numbers can be guessed; this
// can't. Letters and digits only, so no phone cuts the link short.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
const newCode = () => Array.from({ length: 8 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");

/** Splits "16302-AbC123xy" from the SMS link, or null if it isn't one. */
export function parseSmsCode(value) {
  const m = /^(\d{1,10})-([A-Za-z0-9]{8})$/.exec(String(value || ""));
  return m ? { orderId: Number(m[1]), code: m[2] } : null;
}

/**
 * Where a tap on the SMS link should lead. null means the code is wrong, which
 * must look the same as an order that doesn't exist.
 */
export function openedLink(order, code, now = Date.now()) {
  const link = order.payLink || {};
  const real = Buffer.from(String(link.code || ""));
  const given = Buffer.from(String(code));
  if (!real.length || real.length !== given.length || !crypto.timingSafeEqual(real, given)) return null;
  if (order.isPaid || link.state === "paid") return { state: "paid" };
  if (link.state !== "open" || link.expires <= now || reasonNotPayable(order)) return { state: "closed" };
  return { state: "open", url: link.url };
}

const IST_MS = 5.5 * HOURS;
const indiaDay = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);

/**
 * How well the offer is working, for links first sent between two days
 * (inclusive, India time). A payment that had to be flagged is counted apart:
 * until someone looks at it, it has not replaced any cash.
 */
export function payLinkReport(orders, { from, to }, now = Date.now()) {
  const blank = () => ({ orders: 0, texts: 0, paid: 0, paidAmount: 0, saving: 0, waiting: 0, notPaid: 0, toCheck: 0 });
  const total = blank();
  const days = new Map();
  const rows = [];
  for (const o of orders) {
    const l = o.payLink;
    if (!l?.sentAt) continue;
    const day = indiaDay(l.sentAt);
    if (day < from || day > to) continue;
    const toCheck = Boolean(o.payIssue?.paymentId && !o.payIssue.resolved);
    const result = toCheck ? "toCheck"
      : l.state === "paid" && o.isPaid && o.paymentMethod !== "cod" ? "paid"
      : l.state === "open" && l.expires > now ? "waiting" : "notPaid";
    if (!days.has(day)) days.set(day, { day, ...blank() });
    for (const t of [total, days.get(day)]) {
      t.orders += 1;
      t.texts += l.texts || 0;
      t[result] += 1;
      if (result === "paid") {
        t.paidAmount += l.paidAmount || 0;
        t.saving += l.saving || 0;
      }
    }
    rows.push({
      id: o.id, number: o.number, name: `${o.billing?.first_name || ""} ${o.billing?.last_name || ""}`.trim(),
      amount: l.paidAmount || l.amount, texts: l.texts || 0, sentAt: l.sentAt, paidAt: result === "paid" ? l.paidAt : null, result,
    });
  }
  return {
    total,
    days: [...days.values()].sort((a, b) => b.day.localeCompare(a.day)),
    rows: rows.sort((a, b) => b.sentAt - a.sentAt).slice(0, 200),
  };
}

const errorText = (err) => String(err?.error?.description || err?.message || err || "unknown error").slice(0, 200);

export function createPayLinks({ razorpay, wc, siteUrl = "https://sbayurveda.com" }) {
  const ask = (promise) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Razorpay did not answer in time")), TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(timer));
  };

  // One at a time per order.
  const tails = new Map();
  function locked(orderId, fn) {
    const key = String(orderId);
    const job = (tails.get(key) || Promise.resolve()).then(fn);
    const tail = job.catch(() => {});
    tails.set(key, tail);
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return job;
  }

  const mark = (order, changes) => wc.save(order.id, { payLink: { ...order.payLink, ...changes } });

  // Applies a paid link to its order. The caller holds the order's lock.
  async function settle(link) {
    if (link.status !== "paid") return { paid: false };
    const payment = (link.payments || []).find((p) => p.status === "captured") || link.payments?.[0];
    const paymentId = payment?.payment_id;
    if (!paymentId) throw new Error(`link ${link.id} is paid but Razorpay named no payment`);
    const paid = Number(link.amount_paid || payment.amount) / 100;

    const order = await wc.load(Number(link.notes.order_id));
    const done = (o) => ({ paid: true, order: o });
    if (order.payIssue?.paymentId === paymentId) return { ...done(order), issue: true };
    const ours = order.razorpayPaymentId === paymentId;
    if (ours && order.isPaid) return done(order);

    const payLink = { ...order.payLink, id: link.id, state: "paid", paidAt: payment.created_at ? payment.created_at * 1000 : Date.now(), paidAmount: paid };
    let problem = ours ? "" : reasonNotPayable(order);
    if (!problem && !ours && Math.abs(onlineAmount(order).amount - paid) >= 1) {
      problem = `The order changed after the link was sent: it now comes to Rs ${onlineAmount(order).amount} online.`;
    }
    if (problem) {
      const saved = await wc.save(order.id, { payLink, payIssue: { paymentId, amount: paid, reason: problem } });
      console.error(`pay-link: order ${order.number} was paid Rs ${paid} (${paymentId}) but not applied: ${problem}`);
      await wc.note(order.id, `CHECK PAYMENT: the customer paid Rs ${paid} online (${paymentId}), but it was not applied to this order. ${problem} Refund it in Razorpay or correct the order.`).catch(() => {});
      return { ...done(saved), issue: true };
    }

    let saved = await wc.save(order.id, { payLink, payment: { id: paymentId, dropFeeIds: ours ? [] : codFeeIds(order) } });
    // Being paid moves an order to processing. One held on purpose stays held.
    if (order.status === "on-hold") saved = await wc.save(order.id, { status: "on-hold" });
    // Throwing makes Razorpay, or the regular check, try again.
    if (!saved.isPaid) throw new Error(`order ${order.number} did not become paid in WooCommerce`);
    const off = Math.abs(saved.total - paid) >= 1;
    console.log(`pay-link: order ${order.number} paid online, Rs ${paid} (${paymentId})`);
    await wc.note(order.id, `Paid online by link: Rs ${paid} (${paymentId}). No cash to collect.${off ? ` CHECK: the order total now reads Rs ${saved.total}.` : ""}`).catch(() => {});
    return done(saved);
  }

  // Sends the link in our own words, or in Razorpay's if that isn't possible.
  // In the background: the customer may be looking at the page waiting for it.
  async function text(order) {
    const { id, code, amount } = order.payLink;
    try {
      await sendSms("payLink", order.billing.phone, [
        order.number, Math.round(amount), Math.round(order.total), `${TRACK_LINK}p=${order.number}-${code}`,
      ]);
      return;
    } catch (err) {
      console.error(`pay-link: our SMS for order ${order.number} failed, using Razorpay's: ${errorText(err)}`);
    }
    try {
      await ask(razorpay.paymentLink.notifyBy(id, "sms"));
    } catch (err) {
      console.error(`pay-link: no SMS sent for order ${order.number}: ${errorText(err)}`);
      // Counted when the link was saved, so it must be taken back.
      await locked(order.id, async () => {
        const fresh = await wc.load(order.id);
        if (fresh.payLink.id === id) await mark(fresh, { texts: Math.max(0, (fresh.payLink.texts || 0) - 1) });
      }).catch(() => {});
    }
  }

  const codFeeIds = (order) => order.feeLines.filter((f) => /cash on delivery/i.test(f.name) && f.total > 0).map((f) => f.id);
  const isOurs = (link) => Number(link?.notes?.order_id) > 0;

  // Makes sure the open link can take no more money. The caller holds the lock.
  async function close(order) {
    const { id, state } = order.payLink || {};
    if (!id || state !== "open") return order;
    try {
      await ask(razorpay.paymentLink.cancel(id));
    } catch (err) {
      // Refused, most likely because it is already paid or expired.
      let link;
      try {
        link = await ask(razorpay.paymentLink.fetch(id));
      } catch {
        throw fail(503, `Could not cancel the customer's payment link (${errorText(err)}), so nothing was changed. Please try again in a minute.`);
      }
      if (link.status === "paid") return (await settle(link)).order;
      if (!["cancelled", "expired"].includes(link.status)) {
        throw fail(503, `Could not cancel the customer's payment link (${errorText(err)}), so nothing was changed. Please try again in a minute.`);
      }
    }
    return mark(order, { state: "closed", closedAt: Date.now() });
  }

  /** The order's payment link, made if there isn't a usable one. */
  const linkFor = (orderId, { quiet = false } = {}) => locked(orderId, async () => {
    if (!payLinksOn()) throw fail(503, "Payment links are switched off.");
    let order = await wc.load(orderId);
    let no = reasonNotPayable(order);
    if (no) throw fail(409, no);

    const { amount, saving } = onlineAmount(order);
    const now = Date.now();
    const usable = (o) => o.payLink.state === "open" && o.payLink.amount === amount && o.payLink.expires > now + 10 * 60 * 1000;
    if (!usable(order)) {
      order = await close(order);
      no = reasonNotPayable(order);
      if (no) throw fail(409, no);
      const phone = String(order.billing?.phone || "").replace(/\D/g, "").slice(-10);
      // quiet: the customer is paying on our site right now, so no SMS about it.
      const canText = !quiet && /^[6-9]\d{9}$/.test(phone);
      const expires = now + LIFETIME_MS;
      // Our wording compares two prices, so it needs them to differ.
      const ourSms = canText && payLinkSmsOn() && Math.round(amount) < Math.round(order.total) && /^\d+$/.test(String(order.number));
      let link;
      try {
        link = await ask(razorpay.paymentLink.create({
          amount: Math.round(amount * 100),
          currency: "INR",
          accept_partial: false,
          expire_by: Math.floor(expires / 1000),
          // Razorpay never accepts the same reference twice.
          reference_id: `${order.number}-${now.toString(36)}`,
          description: `SB Ayurveda order ${order.number}`,
          customer: {
            name: `${order.billing?.first_name || ""} ${order.billing?.last_name || ""}`.trim() || "Customer",
            ...(canText ? { contact: `+91${phone}` } : {}),
          },
          notify: { sms: canText && !ourSms, email: false },
          reminder_enable: false,
          notes: { order_id: String(order.id), order_number: String(order.number) },
          callback_url: `${siteUrl}/track-order?order=${order.number}`,
          callback_method: "get",
        }));
      } catch (err) {
        throw fail(502, `Razorpay did not make the link: ${errorText(err)}`);
      }
      try {
        order = await wc.save(order.id, { payLink: {
          id: link.id, url: link.short_url, amount, saving, expires, state: "open",
          // Kept when a link is replaced, so the report counts every message
          // and dates the order from its first one.
          sentAt: order.payLink.sentAt || now,
          texts: (order.payLink.texts || 0) + (canText ? 1 : 0),
          // The same for the life of the order, so an earlier SMS still works.
          code: order.payLink.code || newCode(),
        } });
      } catch (err) {
        // A link nobody recorded could not be cancelled when the parcel goes.
        await ask(razorpay.paymentLink.cancel(link.id)).catch(() => {});
        throw err;
      }
      if (ourSms) text(order);
    }
    return { url: order.payLink.url, amount, saving, expires: order.payLink.expires, order };
  });

  /** Runs `book` with the link closed and no payment able to land half way. */
  const beforeBooking = (orderId, book) => locked(orderId, async () => {
    await close(await wc.load(orderId));
    return book();
  });

  /** Applies a link's payment if it has one. */
  async function confirm(linkId) {
    const link = await ask(razorpay.paymentLink.fetch(linkId));
    if (!isOurs(link)) return null;
    return locked(link.notes.order_id, () => settle(link));
  }

  /**
   * For a payment with no cart saved against it: was it made through a link?
   * null means no. `{ ignored: true }` is a link someone made by hand.
   */
  async function confirmPayment(paymentId) {
    const found = await ask(razorpay.paymentLink.all({ payment_id: paymentId }));
    // Checked here as well, in case the filter is ever ignored.
    const link = (found?.payment_links || []).find((l) => (l.payments || []).some((p) => p.payment_id === paymentId));
    if (!link) return null;
    if (!isOurs(link)) return { ignored: true };
    return locked(link.notes.order_id, () => settle(link));
  }

  /**
   * Goes over every order whose link could still take money. This is what
   * catches a payment whose webhook never came, and an order that was cancelled
   * or shipped from another screen with its link still open.
   */
  async function sweep(orders, now = Date.now()) {
    const due = orders.filter(({ payLink: l }) => l?.id && (
      l.state === "open" || (l.state === "closed" && now - (l.closedAt || 0) < WATCH_AFTER_CLOSE_MS)
    ));
    for (const { id, payLink } of due) {
      try {
        await locked(id, async () => {
          const link = await ask(razorpay.paymentLink.fetch(payLink.id));
          if (link.status === "paid") return settle(link);
          const order = await wc.load(id);
          if (order.payLink.state !== "open" || order.payLink.id !== payLink.id) return null;
          if (["cancelled", "expired"].includes(link.status)) return mark(order, { state: "closed", closedAt: now });
          return reasonNotPayable(order) ? close(order) : null;
        });
      } catch (err) {
        console.error(`pay-link: check of order ${id} failed: ${errorText(err)}`);
      }
    }
    return due.length;
  }

  return {
    linkFor,
    beforeBooking,
    confirm,
    confirmPayment,
    sweep,
    /** In the background, after an order is placed. Never throws. */
    offer: (orderId) => (payLinksOn() ? linkFor(orderId) : Promise.resolve(null)).catch((err) => {
      if (err.status !== 409) console.error(`pay-link: none made for order ${orderId}: ${errorText(err)}`);
      return null;
    }),
    /** In the background, after an order changed in a way that ends its link. */
    closeIfDone: (order) => {
      if (order?.payLink?.state !== "open" || !reasonNotPayable(order)) return Promise.resolve();
      return locked(order.id, async () => {
        const fresh = await wc.load(order.id);
        if (reasonNotPayable(fresh)) await close(fresh);
      }).catch((err) => console.error(`pay-link: link of order ${order.id} not closed: ${errorText(err)}`));
    },
  };
}
