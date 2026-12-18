// Text messages to customers, sent through MSG91.
//
// Nothing here is allowed to hold up an order. Every send is bounded by a
// timeout, order messages go out in the background, and with the key missing or
// the switches off the rest of the server behaves as if this file did not exist.
//
// The wording of each message is registered with the telecom operator and held
// by MSG91, so only the template id and its numbers are sent from here. The
// operator silently drops a message whose variables don't fit: every one is
// digits only (whole rupees, never 499.50), apart from the tracking link.

const API = process.env.MSG91_BASE_URL || "https://control.msg91.com";
const TIMEOUT_MS = 8000;

export const TEMPLATES = {
  codOtp: "6b228e8bf5515cdcc6034cf3",    // code, rupees
  loginOtp: "6b228dee6cf5c7bf930f04d3",  // code
  confirmed: "6b228e0d8eb792aeae08d4a2", // order number, rupees
  shipped: "6b228e219e31adc5210e9f45",   // order number, tracking link
  delivered: "6b228e41de346f0d09059ca3", // order number
  delayed: "6b228e5ed7acb61a5d08dcc4",   // order number, days
  // order number, online rupees, COD rupees, link. Set in Hostinger once the
  // operator has approved the wording, which is also what switches it on.
  get payLink() { return String(process.env.MSG91_PAY_LINK_TEMPLATE || "").trim(); },
};

// The operator has approved links starting with exactly this.
export const TRACK_LINK = "https://sbayurveda.com/track-order?";

const on = (v) => /^(on|true|yes|1)$/i.test(String(v || "").trim());
const fail = (status, message) => Object.assign(new Error(message), { status });

// Read on each call rather than at import, so tests can flip them.
export const smsConfigured = () => Boolean(process.env.MSG91_AUTH_KEY);
export const codOtpOn = () => smsConfigured() && on(process.env.SMS_COD_OTP);
export const payLinkSmsOn = () => smsConfigured() && Boolean(TEMPLATES.payLink);
export const orderSmsOn = () => smsConfigured() && on(process.env.SMS_ORDER_UPDATES);

// Ten digits for an Indian mobile, or "" for anything that can't get an SMS.
export function mobile(raw) {
  const digits = String(raw || "").replace(/\D/g, "").slice(-10);
  return /^[6-9]\d{9}$/.test(digits) ? digits : "";
}

export async function sendSms(template, phone, vars) {
  if (!smsConfigured()) throw fail(503, "SMS is not set up on the server yet.");
  const to = mobile(phone);
  if (!to) throw fail(400, "That isn't an Indian mobile number.");

  const recipient = { mobiles: `91${to}` };
  vars.forEach((v, i) => { recipient[`var${i + 1}`] = String(v); });

  let res;
  try {
    res = await fetch(`${API}/api/v5/flow`, {
      method: "POST",
      headers: { "Content-Type": "application/json", accept: "application/json", authkey: process.env.MSG91_AUTH_KEY },
      body: JSON.stringify({ template_id: typeof template === "object" ? template.templateId : TEMPLATES[template], short_url: "0", recipients: [recipient] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw fail(502, "MSG91 did not answer.");
  }
  const data = await res.json().catch(() => ({}));
  // MSG91 reports some failures with a 200, so the body decides.
  if (!res.ok || data.type !== "success") {
    throw fail(502, `MSG91 refused the message: ${String(data.message || res.status).slice(0, 200)}`);
  }
  return String(data.message || "");
}

// --- order messages ----------------------------------------------------------

// Marking last month's orders delivered in bulk must not text all those people.
const MAX_ORDER_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// What the order's status has to be, read fresh, for each message to be true.
const STATUS_FOR = {
  confirmed: ["processing"],
  shipped: ["shipped"],
  delivered: ["delivered"],
  delayed: ["processing", "on-hold", "shipped"],
};

const VARS = {
  confirmed: (o) => [o.number, Math.round(o.total)],
  shipped: (o) => [o.number, `${TRACK_LINK}order=${o.number}`],
  delivered: (o) => [o.number],
  delayed: (o, days) => [o.number, days],
};

/** Why this message should not go out for this order, or "" to send it. */
export function reasonToSkip(order, kind, now = Date.now()) {
  if (order.smsSent?.includes(kind)) return `The "${kind}" SMS was already sent for this order.`;
  if (!STATUS_FOR[kind].includes(order.status)) return `The order is "${order.status}", so this SMS does not apply.`;
  if (!/^\d+$/.test(String(order.number))) return "The order number is not a plain number.";
  if (!mobile(order.billing?.phone)) return "The order has no Indian mobile number.";
  if (now - new Date(order.dateCreated).getTime() > MAX_ORDER_AGE_MS) return "The order is more than 30 days old.";
  return "";
}

// One at a time, so two triggers for the same order can't both find it unsent.
let queue = Promise.resolve();

function sendOnce(orderId, kind, wc, days) {
  const job = queue.then(async () => {
    const order = await wc.load(orderId);
    const skip = reasonToSkip(order, kind);
    if (skip) throw fail(409, skip);
    // Recorded before sending: if anything breaks in between, the customer
    // misses one message rather than getting the same one again and again.
    const saved = await wc.save(orderId, { smsSent: [...(order.smsSent || []), kind] });
    try {
      await sendSms(kind, order.billing.phone, VARS[kind](order, days));
    } catch (err) {
      // Not sent after all, so it must not read as sent, and can be tried again.
      await wc.save(orderId, { smsSent: order.smsSent || [] }).catch(() => {});
      await wc.note(orderId, `The "${kind}" SMS was not sent. ${err.message}`).catch(() => {});
      throw err;
    }
    return saved;
  });
  queue = job.catch(() => {});
  return job;
}

/**
 * Sends the message for something that just happened to an order, in the
 * background. Takes any order status and ignores those without a message.
 * Never throws.
 */
export function orderSms(orderId, kind, wc) {
  if (!orderSmsOn() || !["confirmed", "shipped", "delivered"].includes(kind)) return Promise.resolve(false);
  return sendOnce(orderId, kind, wc).then(
    () => true,
    (err) => {
      if (err.status !== 409) console.error(`sms: "${kind}" for order ${orderId} not sent: ${err.message}`);
      return false;
    },
  );
}

/** The one message a person sends by hand, so its errors go back to them. */
export function delayedSms(orderId, days, wc) {
  const n = Number(days);
  if (!Number.isInteger(n) || n < 1 || n > 30) return Promise.reject(fail(400, "Enter the number of days, from 1 to 30."));
  if (!orderSmsOn()) return Promise.reject(fail(503, "Order SMS is switched off."));
  return sendOnce(orderId, "delayed", wc, n);
}

// --- the server's own address ------------------------------------------------

// The MSG91 key only works from listed IP addresses, and this server sits
// behind Hostinger's CDN, so its real address can only be seen by calling out.
export async function outboundIps() {
  const ask = async (url) => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const text = (await res.text()).trim();
      return res.ok && /^[0-9a-f.:]{7,45}$/i.test(text) ? text : "";
    } catch {
      return "";
    }
  };
  const [v4, v6] = await Promise.all([ask("https://api4.ipify.org"), ask("https://api6.ipify.org")]);
  return { v4, v6 };
}
