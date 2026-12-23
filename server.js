import express from "express";
import cors from "cors";
import crypto from "crypto";
import Razorpay from "razorpay";
import {
  priceCartItems,
  createWooOrder,
  getWooOrder,
  listWooOrders,
  getWooOrderNotes,
  updateWooOrder,
  addWooOrderNote,
  fetchOrdersInRange,
  ALLOWED_ORDER_STATUSES,
  setOrderInvoiceNo,
  getAdminOrder,
} from "./woocommerce.js";
import {
  shiprocketConfigured, parseParcel, courierRates, bookShipment, shipmentLabel, enqueueUpdate,
} from "./shiprocket.js";
import {
  smsConfigured, codOtpOn, orderSmsOn, sendSms, orderSms, delayedSms, outboundIps, mobile,
} from "./sms.js";
import { requestOtp, liveOtp, checkOtp } from "./codOtp.js";
import { createPayLinks, payLinksOn, payLinkReport, parseSmsCode, openedLink } from "./payLink.js";
import { createReminders, checkoutReminderOn, reorderOn, boughtTogether, reminderReport } from "./reminders.js";
import {
  loginOn, emailLoginOn, sessionOf, setSession, accountView, ordersFor,
} from "./account.js";
import { destination, sendLoginOtp, checkLoginOtp } from "./loginOtp.js";
import { createProfiles } from "./profiles.js";
import { createOrderEdits } from "./orderEdit.js";
import { createConsentAsks, checkConsentToken, PREVIEW_ORDER, NEW_YEAR_ASK } from "./offersConsent.js";
import { computeAnalytics } from "./analytics.js";
import {
  startStore, storeStatus, syncAll, allProducts, allOrders, upsertProduct, upsertOrder,
  removeProducts, getProduct,
} from "./store.js";
import {
  buildCustomers, customerSummary, codRisks, filterCustomers, statesPresent, phoneKey,
} from "./customers.js";
import { buildMtr } from "./mtr.js";
import { searchOrders } from "./orderSearch.js";
import { buildInvoice } from "./invoice.js";
import { productsToCsv, csvToProducts, planImport } from "./productCsv.js";
import {
  formatInvoiceNo, nextInvoiceSeq, inNewSeries, pendingNumbers, renumberPlan,
} from "./invoiceNumber.js";
import { DEFAULT_HSN } from "./gst.js";
import { activeBanners, listBanners, saveBanners } from "./banners.js";
import {
  codRules, saveCodRules, blockPhone, unblockPhone, codAvailability, isPhoneBlocked,
} from "./codRules.js";
import {
  createWooProduct,
  updateWooProduct,
  uploadProductImage,
  listProductsNeedingWork,
  listTaxonomy,
  createTerm,
  updateTerm,
  deleteTerm,
  setCodForProducts,
  setHsnForProducts,
  setStockForProducts,
  applyImport,
  deleteProducts,
  mediaUploadConfigured,
  cleanupMedia,
  mediaPathFor,
  MAX_IMAGE_BYTES,
} from "./products.js";
import fs from "fs";
import { findOrphanedPayments, summariseReconciliation } from "./reconcile.js";
import { validateCoupon } from "./coupons.js";
import {
  config as rebuildConfig,
  cooldownRemaining,
  dispatchRebuild,
  latestRun,
  statusMessage,
} from "./siteRebuild.js";
import {
  savePending,
  readRecord,
  markCompleted,
  getCompletedOrder,
  cleanupOld,
  pendingDir,
} from "./pendingOrders.js";

// Cart items come straight from the browser. Pricing now batches them into a
// single WooCommerce call, but an unbounded array is still a resource-
// exhaustion vector — and the Store API itself caps a collection at 100.
// No real cart on this store gets remotely close to this size.
const MAX_CART_ITEMS = 50;

const PORT = process.env.PORT || 3001;
const COD_FEE = Number(process.env.COD_FEE || 36);
// Cash on Delivery is offered only between these two order values: above the
// ceiling a refusal costs most, below the floor the handling costs more than
// the order is worth. The checkout hides the option outside the band, but that
// is a hint to a browser we don't control — this is the check that holds.
const COD_MIN_ORDER_VALUE = Number(process.env.COD_MIN_ORDER_VALUE || 300);
const COD_MAX_ORDER_VALUE = Number(process.env.COD_MAX_ORDER_VALUE || 2200);
const SHIPPING_FEE = Number(process.env.SHIPPING_FEE || 54);
const FREE_SHIPPING_THRESHOLD = Number(process.env.FREE_SHIPPING_THRESHOLD || 799);
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "http://localhost:5173")
  .split(",")
  .map((s) => s.trim());

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});
// Only the tests set this, to keep them off the real Razorpay.
if (process.env.RAZORPAY_BASE_URL) razorpay.api.rq.defaults.baseURL = process.env.RAZORPAY_BASE_URL;

// In-memory cache of server-computed quotes, keyed by Razorpay order id, so
// the payment-verification step never has to trust client-submitted prices —
// it just looks up what we already priced a few seconds earlier. This is
// fine for a single-instance Node process; if the process restarts between
// payment creation and verification (rare — that window is usually seconds),
// verify-payment falls back to re-pricing from the cart it's given.
const quoteCache = new Map();

// Razorpay order id -> the WooCommerce order we already created for it.
//
// verify-payment can legitimately arrive more than once for a single payment:
// an impatient double-click, a network retry, or the browser replaying the
// request. Without this, each arrival created another WooCommerce order, so one
// payment could show up as two or three orders. Answering the repeat call with
// the order we made the first time keeps it to exactly one.
const completedPayments = new Map();
// Orders currently being created, so concurrent retries can await the first
// attempt rather than starting their own.
const inFlightPayments = new Map();
const COMPLETED_PAYMENT_TTL_MS = 24 * 60 * 60 * 1000;

function rememberCompletedPayment(razorpayOrderId, order) {
  completedPayments.set(razorpayOrderId, { order, at: Date.now() });
  if (completedPayments.size > 2000) {
    const cutoff = Date.now() - COMPLETED_PAYMENT_TTL_MS;
    for (const [key, value] of completedPayments) {
      if (value.at < cutoff) completedPayments.delete(key);
    }
  }
}

function computeShippingFee(subtotalAfterDiscount) {
  return subtotalAfterDiscount >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;
}

// The single place a paid order becomes a WooCommerce order.
//
// Two things can trigger it — the customer's browser returning from Razorpay,
// or Razorpay's webhook — and either may arrive first, twice, or not at all.
// Routing both through here means exactly one order per payment: already-done
// is returned from memory or disk, and a request that arrives while another is
// mid-creation waits for that one instead of racing it.
async function ensureOrderForPayment({ razorpayOrderId, razorpayPaymentId, fallback = {} }) {
  const remembered = completedPayments.get(razorpayOrderId);
  if (remembered) return { order: remembered.order, duplicate: true };

  // Disk survives the restart that a deploy causes mid-payment.
  const persisted = getCompletedOrder(razorpayOrderId);
  if (persisted) {
    rememberCompletedPayment(razorpayOrderId, persisted);
    return { order: persisted, duplicate: true };
  }

  const inFlight = inFlightPayments.get(razorpayOrderId);
  if (inFlight) return { order: await inFlight, duplicate: true };

  const creation = (async () => {
    const record = readRecord(razorpayOrderId);
    const customer = record?.customer || fallback.customer;
    const attribution = record?.attribution || fallback.attribution;

    // Prefer the quote priced when the payment was started — it's what the
    // customer was actually charged.
    let quote = quoteCache.get(razorpayOrderId) || record?.quote;
    if (!quote) {
      // Only reachable for a payment started before this record-keeping
      // existed. Re-price from the cart the browser sent, reapplying the same
      // coupon and shipping so the order can't overstate what was charged.
      if (!Array.isArray(fallback.items) || fallback.items.length === 0) {
        throw new Error("no saved quote and no cart to re-price from");
      }
      const priced = await priceCartItems(fallback.items);
      const coupon = fallback.couponCode
        ? validateCoupon(fallback.couponCode, priced.subtotal)
        : { valid: false, discount: 0 };
      const discounted = Math.max(priced.subtotal - (coupon.valid ? coupon.discount : 0), 0);
      quote = { priced, coupon, shippingFee: computeShippingFee(discounted) };
    }

    // Money has already left the customer's account by the time we get here, so
    // never refuse to record the order. If the delivery details are missing,
    // fall back to the name/email/phone Razorpay holds for the payment, book
    // the order on-hold and flag it, rather than leaving a paid customer with
    // nothing — which is what used to happen.
    let resolved = customer;
    let incomplete = false;
    if (!resolved?.email && !resolved?.phone) {
      incomplete = true;
      let fromGateway = {};
      try {
        const payment = await razorpay.payments.fetch(razorpayPaymentId);
        fromGateway = {
          email: payment?.email || "",
          phone: String(payment?.contact || "").replace(/\D/g, "").slice(-10),
        };
      } catch (err) {
        console.error(`could not read payment ${razorpayPaymentId} from Razorpay: ${err.message}`);
      }
      resolved = {
        name: fromGateway.email ? fromGateway.email.split("@")[0] : "Customer",
        email: fromGateway.email,
        phone: fromGateway.phone,
        flatBuilding: "",
        area: "",
        city: "",
        state: "",
        pincode: "",
      };
    }

    const order = await createWooOrder({
      pricedItems: quote.priced,
      customer: resolved,
      paymentMethod: "razorpay",
      paymentTitle: "Razorpay (UPI/Card)",
      setPaid: true,
      // An order with no address can't be picked, so it waits on-hold for
      // someone to call the customer instead of joining the dispatch queue.
      status: incomplete ? "on-hold" : "processing",
      shippingFee: quote.shippingFee,
      coupon: quote.coupon,
      transactionId: razorpayPaymentId,
      attribution,
      metaData: [
        { key: "razorpay_order_id", value: razorpayOrderId },
        { key: "razorpay_payment_id", value: razorpayPaymentId },
        ...(incomplete ? [{ key: "_sba_needs_review", value: "yes" }] : []),
      ],
    });
    showInAccount(order.id);

    if (incomplete) {
      // Marking an order paid makes WooCommerce run payment_complete(), which
      // moves it to processing and overrides the status asked for at creation.
      // Without this second call an order with no address sits in the dispatch
      // queue looking ready to pick.
      await updateWooOrder(order.id, { status: "on-hold" }).catch((err) =>
        console.error(`could not hold order ${order.id} for review: ${err.message}`)
      );
      order.status = "on-hold";

      // A note is what actually surfaces this to whoever opens the order, in
      // this dashboard or in wp-admin.
      await addWooOrderNote(
        order.id,
        `NEEDS REVIEW — payment ${razorpayPaymentId} succeeded but the delivery address was never received, ` +
        `so this order was rebuilt from the payment record alone. Contact the customer for their address ` +
        `before dispatch, then move the order to Processing.`,
        { customerNote: false }
      ).catch((err) => console.error(`could not add review note to ${order.id}: ${err.message}`));

      console.error(
        `ORDER NEEDS REVIEW: created order ${order.number} from payment ${razorpayPaymentId} without an address`
      );
    } else {
      orderSms(order.id, "confirmed", liveOrders);
    }

    return order;
  })();

  inFlightPayments.set(razorpayOrderId, creation);
  try {
    const order = await creation;
    rememberCompletedPayment(razorpayOrderId, order);
    markCompleted(razorpayOrderId, order);
    quoteCache.delete(razorpayOrderId);
    return { order, duplicate: false };
  } finally {
    inFlightPayments.delete(razorpayOrderId);
  }
}

// A deliberately dependency-free rate limiter. An earlier attempt at this used
// express-rate-limit and took payments offline for days: the package was never
// installed in the runtime's node_modules, so the import crashed the process on
// its next restart. Fixed-window counting in a plain Map is all this
// single-instance server needs, and it can never fail to resolve at import.
function createRateLimiter({ windowMs, max, message }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || "unknown";
    const entry = hits.get(key);

    if (!entry || now - entry.startedAt > windowMs) {
      hits.set(key, { startedAt: now, count: 1 });
      // Opportunistic sweep — without it the Map grows once per unique IP and
      // never shrinks, which is a slow memory leak on a long-lived process.
      if (hits.size > 5000) {
        for (const [k, v] of hits) {
          if (now - v.startedAt > windowMs) hits.delete(k);
        }
      }
      return next();
    }

    entry.count += 1;
    if (entry.count > max) {
      res.setHeader("Retry-After", Math.ceil((entry.startedAt + windowMs - now) / 1000));
      return res.status(429).json({ error: message });
    }
    next();
  };
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a ?? ""));
  const bufB = Buffer.from(String(b ?? ""));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const FIFTEEN_MIN = 15 * 60 * 1000;

// Order lookup requires a matching contact, but without a limit an attacker who
// knows one phone number could still script through order ids looking for it.
const orderLookupLimiter = createRateLimiter({
  windowMs: FIFTEEN_MIN,
  max: 60,
  message: "Too many lookups. Please wait a few minutes and try again.",
});
const orderCreationLimiter = createRateLimiter({
  windowMs: FIFTEEN_MIN,
  max: 40,
  message: "Too many attempts. Please wait a few minutes and try again.",
});
// Each of these can send a paid SMS to a number the caller typed. Going over
// only means the order is placed with its phone unverified.
const otpLimiter = createRateLimiter({
  windowMs: FIFTEEN_MIN,
  max: 20,
  message: "Too many codes requested. Please wait a few minutes.",
});

// ---------------------------------------------------------------------------
// Admin dashboard auth
//
// The admin order history exposes every customer's name, phone, email and
// address, so the gate has to live here on the server — a frontend-only check
// would leave the underlying endpoint open to anyone who found its URL. Both
// values come from the environment; if either is missing the admin routes stay
// switched off rather than falling back to a guessable default.
// ---------------------------------------------------------------------------
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || "";
const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;
const adminConfigured = Boolean(ADMIN_PASSWORD && ADMIN_TOKEN_SECRET);

// Sessions are a signed expiry stamp rather than a stored id, so a restart
// doesn't sign everyone out and there's no session table to keep.
function signAdminToken(expiresAt) {
  const payload = String(expiresAt);
  const sig = crypto.createHmac("sha256", ADMIN_TOKEN_SECRET).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

function verifyAdminToken(token) {
  if (!adminConfigured || typeof token !== "string") return false;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return false;
  const expected = crypto.createHmac("sha256", ADMIN_TOKEN_SECRET).update(payload).digest("hex");
  if (!timingSafeEqualStr(sig, expected)) return false;
  return Number(payload) > Date.now();
}

const adminLoginLimiter = createRateLimiter({
  windowMs: FIFTEEN_MIN,
  max: 8,
  message: "Too many sign-in attempts. Please wait 15 minutes and try again.",
});
const adminDataLimiter = createRateLimiter({
  windowMs: FIFTEEN_MIN,
  max: 600,
  message: "Too many requests. Please slow down.",
});
// Writes change real orders, so they get a tighter budget than reads — still
// far above what hand-editing orders in the dashboard could ever reach.
const adminWriteLimiter = createRateLimiter({
  windowMs: FIFTEEN_MIN,
  max: 200,
  message: "Too many changes at once. Please wait a moment and retry.",
});

function requireAdmin(req, res, next) {
  if (!adminConfigured) {
    return res.status(503).json({ error: "Admin access is not configured on this server." });
  }
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!verifyAdminToken(token)) {
    return res.status(401).json({ error: "Session expired. Please sign in again." });
  }
  // Customer PII must never sit in the CDN or a browser disk cache.
  res.setHeader("Cache-Control", "no-store, private");
  next();
}

const app = express();
// Hostinger terminates TLS and proxies to this app, so every request would
// otherwise appear to come from the proxy's own IP — trust exactly one hop
// of X-Forwarded-For so rate limiting (and req.ip generally) sees the real
// client IP instead of rate-limiting all customers as a single "user".
app.set("trust proxy", 1);
// Keep the raw bytes around: Razorpay signs the exact body it sent, so the
// webhook signature can only be checked against the unparsed payload.
app.use(
  express.json({
    // Product images arrive as base64 inside JSON rather than as multipart:
    // it needs no parser, and this server gaining a dependency once took
    // payments down for days. base64 inflates by about a third, so the limit
    // is the image cap plus headroom.
    limit: Math.ceil(MAX_IMAGE_BYTES * 1.4),
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || ALLOWED_ORIGINS.includes(origin)) cb(null, true);
      else cb(new Error("Not allowed by CORS"));
    },
    // The customer's sign-in cookie. Only the origins listed above can use it.
    credentials: true,
  })
);
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});

// When the running code was last written to disk.
//
// Deploys here are a pull on the host, not a pipeline we can watch, so there
// was no way to tell from outside whether a push had actually landed — which
// matters before making any call whose safety depends on the new code. This
// file's own mtime changes on every deploy and is the one fact that answers
// it. A timestamp is all it reveals.
const DEPLOYED_AT = (() => {
  try {
    return fs.statSync(new URL(import.meta.url)).mtime.toISOString();
  } catch {
    return null;
  }
})();

app.get("/api/health", (req, res) => res.json({ ok: true, deployedAt: DEPLOYED_AT }));

// Razorpay tells us server-to-server the moment a payment is captured.
//
// This is what makes an order independent of the customer's phone. A UPI payer
// leaves for GPay/PhonePe and may never return — app closed, screen locked, tab
// dropped by Android — in which case the browser's verify-payment call never
// happens and, before this existed, no order was created and nothing was even
// logged, because nothing reached the server at all.
//
// Whichever arrives first wins and the other becomes a no-op; both go through
// ensureOrderForPayment, so a payment can still only ever produce one order.
app.post("/api/razorpay/webhook", async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    console.error("razorpay webhook received but RAZORPAY_WEBHOOK_SECRET is not set");
    return res.status(503).json({ error: "Webhook not configured" });
  }

  // Signed over the exact bytes Razorpay sent, so this must use the raw body.
  const signature = req.headers["x-razorpay-signature"];
  const expected = crypto
    .createHmac("sha256", secret)
    .update(req.rawBody || Buffer.from(""))
    .digest("hex");
  if (!signature || !timingSafeEqualStr(signature, expected)) {
    // Anyone can reach this URL, so an unsigned call is treated as hostile.
    return res.status(400).json({ error: "Invalid signature" });
  }

  const event = req.body?.event;
  const payment = req.body?.payload?.payment?.entity;

  const linkId = event === "payment_link.paid" && req.body?.payload?.payment_link?.entity?.id;
  if (linkId) {
    try {
      const result = await payLinks.confirm(linkId);
      if (result) return res.json({ ok: true, orderNumber: result.order?.number });
      // Not a COD link. It may be one for the extra after an order was changed.
      const extra = await orderEdits.topUpPaid(linkId);
      return res.json({ ok: true, ...(extra ? { orderNumber: extra.order?.number, topUp: true } : { ignored: event }) });
    } catch (err) {
      console.error(`webhook error: PAID LINK NOT APPLIED ${linkId}: ${err.message || err.error?.description}`);
      return res.status(500).json({ error: "Could not record payment" });
    }
  }

  // Acknowledge anything we don't act on, so Razorpay doesn't keep retrying it.
  if (event !== "payment.captured" || !payment?.order_id) {
    return res.json({ ok: true, ignored: event || "unknown" });
  }

  try {
    // No cart was saved for it, so it did not start at the checkout. It may
    // have come through a payment link, whose order already exists.
    if (!completedPayments.has(payment.order_id) && !inFlightPayments.has(payment.order_id) && !readRecord(payment.order_id)) {
      const viaLink = await payLinks.confirmPayment(payment.id);
      if (viaLink?.ignored) return res.json({ ok: true, ignored: "payment link made by hand" });
      if (viaLink) return res.json({ ok: true, orderNumber: viaLink.order?.number });
    }
    const { order, duplicate } = await ensureOrderForPayment({
      razorpayOrderId: payment.order_id,
      razorpayPaymentId: payment.id,
    });
    if (!duplicate) {
      console.log(
        `webhook recovered order ${order.number} for payment ${payment.id} ` +
        `(customer never made it back from their payment app)`
      );
    }
    res.json({ ok: true, orderNumber: order.number, duplicate });
  } catch (err) {
    // Deliberately a 500: Razorpay retries failed webhooks, and a retry is
    // exactly what a paid-but-unrecorded order needs.
    console.error(
      `webhook error: ORDER NOT RECORDED for razorpay_payment_id=${payment.id} ` +
      `razorpay_order_id=${payment.order_id}: ${err.message || err.error?.description}`
    );
    res.status(500).json({ error: "Could not record order" });
  }
});

// --- Admin order history -----------------------------------------------------

app.post("/api/admin/login", adminLoginLimiter, (req, res) => {
  if (!adminConfigured) {
    return res.status(503).json({ error: "Admin access is not configured on this server." });
  }
  const { username, password } = req.body || {};
  const userOk = timingSafeEqualStr(username, ADMIN_USER);
  const passOk = timingSafeEqualStr(password, ADMIN_PASSWORD);
  // Check both before answering so the response doesn't reveal which half was
  // wrong, and answer identically either way.
  if (!userOk || !passOk) {
    return res.status(401).json({ error: "Incorrect username or password." });
  }
  const expiresAt = Date.now() + ADMIN_SESSION_MS;
  res.setHeader("Cache-Control", "no-store, private");
  res.json({ token: signAdminToken(expiresAt), expiresAt });
});

app.get("/api/admin/orders", adminDataLimiter, requireAdmin, async (req, res) => {
  try {
    const { page, perPage, after, before, status, search } = req.query;
    // A search covers every order in the local copy, not just the latest page
    // WooCommerce would return, so an older order number is still found.
    if (search && String(search).trim() && allOrders().length) {
      return res.json({ success: true, ...searchOrders(allOrders(), { search, status, after, before, page, perPage }) });
    }
    const result = await listWooOrders({
      page: Number(page) || 1,
      perPage: Number(perPage) || 50,
      after,
      before,
      status,
      search,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("admin-orders error:", err.message);
    res.status(502).json({ error: "Could not load orders from WooCommerce." });
  }
});

// Aggregating a range means paging through every order in it, which is far too
// slow to redo on each panel render. Results are cached briefly and keyed by the
// range, so flipping between 7/30/90 days stays instant.
const analyticsCache = new Map();
const ANALYTICS_TTL_MS = 5 * 60 * 1000;

function isIsoDay(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

app.get("/api/admin/analytics", adminDataLimiter, requireAdmin, async (req, res) => {
  try {
    const { from, to } = req.query;
    if (!isIsoDay(from) || !isIsoDay(to) || from > to) {
      return res.status(400).json({ error: "Invalid date range." });
    }

    // The comparison window is the same number of days ending the day before
    // this one starts, so "vs previous" compares like with like.
    const spanDays = Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000) + 1;
    if (spanDays > 400) {
      return res.status(400).json({ error: "Please choose a range of a year or less." });
    }
    const prevTo = new Date(`${from}T00:00:00Z`);
    prevTo.setUTCDate(prevTo.getUTCDate() - 1);
    const prevFrom = new Date(prevTo);
    prevFrom.setUTCDate(prevFrom.getUTCDate() - (spanDays - 1));
    const previousTo = prevTo.toISOString().slice(0, 10);
    const previousFrom = prevFrom.toISOString().slice(0, 10);

    const cacheKey = `${from}:${to}`;
    const hit = analyticsCache.get(cacheKey);
    if (hit && Date.now() - hit.at < ANALYTICS_TTL_MS) {
      return res.json({ success: true, cached: true, ...hit.data });
    }

    // One fetch spanning both windows, then split in memory.
    const orders = await fetchOrdersInRange({
      after: `${previousFrom}T00:00:00`,
      before: `${to}T23:59:59`,
    });
    const data = computeAnalytics(orders, { from, to, previousFrom, previousTo });

    analyticsCache.set(cacheKey, { at: Date.now(), data });
    if (analyticsCache.size > 100) {
      for (const [key, value] of analyticsCache) {
        if (Date.now() - value.at > ANALYTICS_TTL_MS) analyticsCache.delete(key);
      }
    }

    res.json({ success: true, cached: false, ...data });
  } catch (err) {
    console.error("admin-analytics error:", err.message);
    res.status(502).json({ error: "Could not build analytics from WooCommerce." });
  }
});

// Finds captured payments that never became an order, and optionally creates
// them. Reconciliation has to come from Razorpay rather than our own records —
// the whole failure mode is that our side has no trace of the order.
//
// Defaults to a dry run: this creates real orders, so it reports first and only
// acts when explicitly told to.
app.post("/api/admin/recover-payments", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 60);
    const apply = req.query.apply === "true";

    const to = Math.floor(Date.now() / 1000);
    const from = to - days * 86400;

    const payments = await razorpay.payments.all({ from, to, count: 100 });
    const captured = (payments?.items || []).filter((p) => p.status === "captured");

    // Every order in the window, so we know which payments are already booked.
    const orders = await fetchOrdersInRange({
      after: new Date(from * 1000).toISOString().slice(0, 19),
      before: new Date(to * 1000).toISOString().slice(0, 19),
    });
    const booked = new Set(orders.flatMap((o) => [o.razorpayPaymentId, o.payIssue?.paymentId]).filter(Boolean));

    const orphans = findOrphanedPayments({
      capturedPayments: captured,
      bookedPaymentIds: booked,
      hasSavedCart: (razorpayOrderId) => Boolean(readRecord(razorpayOrderId)?.quote),
    });

    const recovered = [];
    const needsManualEntry = orphans.filter((o) => !o.recoverable);

    for (const orphan of orphans.filter((o) => o.recoverable)) {
      if (!apply) {
        recovered.push({ ...orphan, wouldCreate: true });
        continue;
      }
      try {
        const { order } = await ensureOrderForPayment({
          razorpayOrderId: orphan.razorpayOrderId,
          razorpayPaymentId: orphan.paymentId,
        });
        recovered.push({ ...orphan, orderNumber: order.number });
      } catch (err) {
        needsManualEntry.push({ ...orphan, reason: err.message });
      }
    }

    res.json({
      success: true,
      dryRun: !apply,
      windowDays: days,
      ...summariseReconciliation(captured, orphans),
      recovered,
      needsManualEntry,
    });
  } catch (err) {
    console.error("recover-payments error:", err.message);
    res.status(502).json({ error: "Could not reconcile payments." });
  }
});

app.get("/api/admin/orders/:id/notes", adminDataLimiter, requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, notes: await getWooOrderNotes(req.params.id) });
  } catch (err) {
    console.error("admin-order-notes error:", err.message);
    res.status(502).json({ error: "Could not load order notes." });
  }
});

// Only http(s) links are accepted — a courier tracking field that accepted
// javascript: or data: URLs would be a stored-XSS hole aimed at whoever opens
// the order next, in this dashboard or in wp-admin.
function isSafeHttpUrl(value) {
  if (value === "") return true; // explicit clear
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

app.patch("/api/admin/orders/:id", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const { status, tracking, markPaid, billing, shipping } = req.body || {};
    for (const [name, value] of [["billing", billing], ["shipping", shipping]]) {
      if (value !== undefined && (typeof value !== "object" || value === null || Array.isArray(value))) {
        return res.status(400).json({ error: `Invalid ${name} address.` });
      }
    }
    // Only the literal true marks an order paid; nothing truthy-ish does, and
    // false is not "unpay" — it is simply no instruction.
    if (markPaid !== undefined && typeof markPaid !== "boolean") {
      return res.status(400).json({ error: "markPaid must be true or false." });
    }

    if (status !== undefined && !ALLOWED_ORDER_STATUSES.includes(status)) {
      return res.status(400).json({ error: "That order status isn't allowed." });
    }
    if (tracking !== undefined) {
      if (typeof tracking !== "object" || tracking === null) {
        return res.status(400).json({ error: "Invalid tracking details." });
      }
      if (tracking.carrierUrl !== undefined && !isSafeHttpUrl(String(tracking.carrierUrl))) {
        return res.status(400).json({ error: "Tracking link must be a http:// or https:// URL." });
      }
    }

    const order = await updateWooOrder(req.params.id, { status, tracking, markPaid, billing, shipping });
    upsertOrder(order);
    payLinks.closeIfDone(order);
    if (status) orderSms(order.id, status, liveOrders);
    res.json({ success: true, order });
  } catch (err) {
    console.error("admin-order-update error:", err.message);
    res.status(502).json({ error: "Could not save the change to WooCommerce." });
  }
});

// Staged product and banner images, served so WooCommerce can collect them.
//
// Public by necessity: WordPress fetches these over plain HTTP with no
// credential of ours. They are product photographs about to be published
// anyway, and the filenames carry random bytes so the directory cannot be
// walked by guessing.
const MEDIA_TYPES = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  webp: "image/webp", gif: "image/gif", avif: "image/avif",
};

app.get("/media/:id", (req, res) => {
  const file = mediaPathFor(req.params.id);
  if (!file || !fs.existsSync(file)) return res.status(404).end();
  const ext = String(req.params.id).split(".").pop().toLowerCase();
  const type = MEDIA_TYPES[ext];
  if (!type) return res.status(404).end();
  res.setHeader("Content-Type", type);
  res.setHeader("Cache-Control", "public, max-age=86400");
  fs.createReadStream(file).pipe(res);
});

// ---------------------------------------------------------------------------
// The local copy — every dashboard read comes from here, not from WordPress
// ---------------------------------------------------------------------------

app.get("/api/admin/store/status", adminDataLimiter, requireAdmin, (req, res) => {
  res.json({ success: true, ...storeStatus() });
});

app.post("/api/admin/store/sync", adminWriteLimiter, requireAdmin, async (req, res) => {
  // Invoice numbers are topped up by the store's after-sync hook (see
  // startStore below), the same as for every scheduled sync.
  const result = await syncAll({ reason: "manual" });
  res.json({ success: true, ...result });
});

// ---------------------------------------------------------------------------
// Rebuilding the public site, so a price change reaches the Google feed.
//
// The feed and the prices baked into the prerendered product pages are
// written by the frontend's build. It runs nightly, but after a deliberate
// price change the shop owner should not have to wait until 03:00, so this
// asks GitHub Actions to run the same workflow now.
// ---------------------------------------------------------------------------

let lastRebuildAt = null;

app.get("/api/admin/site/rebuild", adminDataLimiter, requireAdmin, async (req, res) => {
  const { token, cooldownMs } = rebuildConfig();
  const configured = Boolean(token);
  // GitHub being unreachable must not break the settings page.
  const run = configured ? await latestRun().catch(() => null) : null;
  const cooldownMsRemaining = cooldownRemaining(lastRebuildAt, Date.now(), cooldownMs);
  res.json({
    success: true,
    configured,
    run,
    cooldownMsRemaining,
    message: statusMessage({ run, cooldownMsRemaining, configured }),
  });
});

app.post("/api/admin/site/rebuild", adminWriteLimiter, requireAdmin, async (req, res) => {
  const { cooldownMs } = rebuildConfig();
  const remaining = cooldownRemaining(lastRebuildAt, Date.now(), cooldownMs);
  if (remaining > 0) {
    return res.status(429).json({
      error: statusMessage({ cooldownMsRemaining: remaining }),
      cooldownMsRemaining: remaining,
    });
  }

  try {
    await dispatchRebuild();
  } catch (err) {
    // Only start the cooldown once something was actually queued, so a
    // misconfiguration does not also lock the button for three minutes.
    const status = err.code === "unconfigured" ? 503 : err.code === "forbidden" ? 502 : 502;
    return res.status(status).json({ error: err.message, code: err.code || null });
  }

  lastRebuildAt = Date.now();
  res.json({
    success: true,
    // GitHub takes a moment to register the run, so the page polls rather
    // than expecting it in this response.
    message: "Rebuilding. Your prices will be in the Google feed in a few minutes.",
  });
});

// Puts a series issued out of order back into date order. One-off: the
// ongoing path never renumbers anything.
app.post("/api/admin/invoices/renumber", adminWriteLimiter, requireAdmin, async (req, res) => {
  const plan = renumberPlan(allOrders());
  if (req.body?.apply !== true) {
    return res.json({ success: true, applied: false, willChange: plan.length, sample: plan.slice(0, 10) });
  }
  if (numbering) return res.status(409).json({ error: "Numbering is already running." });

  numbering = true;
  let done = 0;
  const failed = [];
  try {
    for (const item of plan) {
      try {
        upsertOrder(await setOrderInvoiceNo(item.id, item.invoiceNo));
        done += 1;
      } catch (err) {
        failed.push({ id: item.id, reason: err.message });
        break;
      }
    }
  } finally {
    numbering = false;
  }
  res.json({ success: true, applied: true, changed: done, failed });
});

// Every product, since inception. The old endpoint paged twenty at a time
// through WordPress because each page cost the better part of two seconds;
// this one is a filter over memory.
app.get("/api/admin/catalogue", adminDataLimiter, requireAdmin, (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase();
  const need = String(req.query.need || "");
  let rows = allProducts();

  if (q) {
    rows = rows.filter((p) =>
      `${p.name} ${p.sku} ${(p.brands || []).map((b) => b.name).join(" ")}`.toLowerCase().includes(q));
  }
  // No `need` means the whole catalogue. "any" narrows to products the shop is
  // hiding; a specific value narrows to one reason.
  if (need === "any") rows = rows.filter((p) => (p.missing || []).length);
  else if (need) rows = rows.filter((p) => (p.missing || []).includes(need));

  // Price filtering is what makes a bulk change usable: "every product over
  // ₹2,000" is the rule someone actually wants to apply, not a list of ids.
  const priceOf = (p) => Number(p.salePrice || p.price || p.regularPrice || 0);
  const minPrice = Number(req.query.minPrice);
  const maxPrice = Number(req.query.maxPrice);
  if (Number.isFinite(minPrice)) rows = rows.filter((p) => priceOf(p) >= minPrice);
  if (Number.isFinite(maxPrice)) rows = rows.filter((p) => priceOf(p) <= maxPrice);

  const cod = String(req.query.cod || "any");
  if (cod === "off") rows = rows.filter((p) => p.codDisabled);
  else if (cod === "on") rows = rows.filter((p) => !p.codDisabled);

  // "Products with no HSN code" is both a filter and a prompt: the tax report
  // silently falls back to 3004 for them, so the catalogue should be able to
  // show which products are relying on that and offer to write it down.
  const stock = String(req.query.stock || "any");
  if (stock !== "any") rows = rows.filter((p) => (p.stockMode || "unlimited") === stock);

  const hasHsn = (p) => String(p.hsn || "").trim() !== "";
  if (String(req.query.hsn || "") === "missing") rows = rows.filter((p) => !hasHsn(p));

  const total = rows.length;
  const page = Math.max(1, Number(req.query.page) || 1);
  const perPage = Math.min(Math.max(1, Number(req.query.perPage) || 50), 500);
  res.json({
    success: true,
    total,
    // Counted over the whole catalogue, not this filtered page, because the
    // offer to fix them is catalogue-wide.
    withoutHsn: allProducts().filter((p) => String(p.hsn || "").trim() === "").length,
    hsnMissingIds: rows.filter((p) => !hasHsn(p)).map((p) => p.id),
    page,
    perPage,
    products: rows.slice((page - 1) * perPage, page * perPage),
    // Every id behind the current filter, so "apply to all 340 of these" does
    // not mean paging through them first.
    matchingIds: rows.map((p) => p.id),
    counts: {
      all: allProducts().length,
      codOff: allProducts().filter((p) => p.codDisabled).length,
      missingImage: allProducts().filter((p) => (p.missing || []).includes("image")).length,
      missingDescription: allProducts().filter((p) => (p.missing || []).includes("description")).length,
      missingPrice: allProducts().filter((p) => (p.missing || []).includes("price")).length,
    },
  });
});

// Every order since inception, not the most recent hundred.
app.get("/api/admin/ledger", adminDataLimiter, requireAdmin, (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase();
  const status = String(req.query.status || "any");
  let rows = allOrders();
  if (status !== "any") rows = rows.filter((o) => o.status === status);
  if (q) {
    rows = rows.filter((o) =>
      `${o.number} ${o.billing?.first_name || ""} ${o.billing?.last_name || ""} ${o.billing?.phone || ""} ${o.billing?.email || ""}`
        .toLowerCase().includes(q));
  }
  const page = Math.max(1, Number(req.query.page) || 1);
  const perPage = Math.min(Math.max(1, Number(req.query.perPage) || 50), 500);
  res.json({
    success: true,
    total: rows.length,
    page,
    perPage,
    orders: rows.slice((page - 1) * perPage, page * perPage),
  });
});

const CUSTOMER_SORTS = {
  value: (a, b) => b.lifetimeValue - a.lifetimeValue,
  orders: (a, b) => b.orders - a.orders,
  recent: (a, b) => String(b.lastOrderAt || "").localeCompare(String(a.lastOrderAt || "")),
  cancelled: (a, b) => b.cancelled - a.cancelled || b.cancelRate - a.cancelRate,
};

app.get("/api/admin/customers", adminDataLimiter, requireAdmin, (req, res) => {
  const { customers, unidentified } = buildCustomers(allOrders());
  const risky = new Set(codRisks(customers).map((c) => c.phone));
  // Admin-only, so listing them here is fine — and without it the page cannot
  // show that a number has already been blocked, which left the button looking
  // like it had done nothing.
  const blocked = new Set(codRules().blockedPhones.map((b) => b.phone));

  const withBlocked = customers.map((c) => ({ ...c, codBlocked: blocked.has(c.phone) }));
  // Every filter in one place, so a new one cannot quietly cancel the others.
  // `risk` is the point of the screen: the numbers worth refusing COD to.
  let rows = filterCustomers(withBlocked, req.query, { risky });

  const sort = CUSTOMER_SORTS[req.query.sort] || CUSTOMER_SORTS.value;
  rows = [...rows].sort(sort);

  const page = Math.max(1, Number(req.query.page) || 1);
  const perPage = Math.min(Math.max(1, Number(req.query.perPage) || 50), 500);
  res.json({
    success: true,
    total: rows.length,
    unidentified,
    summary: customerSummary(customers),
    atRisk: codRisks(customers).slice(0, 25).map((c) => ({ ...c, codBlocked: blocked.has(c.phone) })),
    blockedCount: blocked.size,
    states: statesPresent(customers),
    customers: rows.slice((page - 1) * perPage, page * perPage),
    filtered: rows.length !== customers.length,
  });
});

// ---------------------------------------------------------------------------
// Tax — the monthly return
// ---------------------------------------------------------------------------

function hsnMap() {
  const map = {};
  for (const p of allProducts()) if (p.hsn) map[p.id] = p.hsn;
  return map;
}

// ---------------------------------------------------------------------------
// Tax invoices
// ---------------------------------------------------------------------------
//
// Built from the same rows the GST return is built from, and served as data
// rather than as a rendered document: the dashboard draws it on screen and
// writes the PDF, so one definition of the numbers serves both.

// The catalogue's list prices, for the invoice's MRP column.
function mrpMap() {
  const map = {};
  for (const p of allProducts()) {
    const mrp = Number(p.regularPrice) || 0;
    if (mrp > 0) map[p.id] = mrp;
  }
  return map;
}

// Keeping the invoice series complete.
//
// Numbers used to be taken only when a PDF was produced, which left most
// orders with none and handed the few that were downloaded numbers out of
// date order. An invoice number belongs to an order from the moment it
// exists, so the series is topped up after every sync instead: any order in
// the new series without a number gets the next one, oldest first.
//
// Writes are serial and one order at a time. This runs behind a sync on a
// shared host, and a burst of concurrent writes into WordPress is how the
// storefront goes down.
let numbering = false;
let lastNumbering = null;

async function topUpInvoiceNumbers() {
  if (numbering) return null;
  const plan = pendingNumbers(allOrders());
  if (!plan.length) return null;

  numbering = true;
  let done = 0;
  const failed = [];
  try {
    for (const item of plan) {
      try {
        upsertOrder(await setOrderInvoiceNo(item.id, item.invoiceNo));
        done += 1;
      } catch (err) {
        // Stop at the first failure rather than skipping a number: a gap in
        // the series is the thing this exists to prevent.
        failed.push({ id: item.id, reason: err.message });
        break;
      }
    }
  } finally {
    numbering = false;
    lastNumbering = { at: new Date().toISOString(), assigned: done, failed };
  }
  if (done) console.log(`invoice numbers: assigned ${done}`);
  return lastNumbering;
}

// Issuing an invoice number.
//
// Serialised through one promise chain: two downloads started together must
// not be handed the same number, and this server is a single process, so a
// chained tail is enough without reaching for a lock library.
let issuing = Promise.resolve();

async function issueInvoiceNo(order) {
  if (order.invoiceNo) return order.invoiceNo;
  // Orders from before the cutover were already invoiced under their order
  // number; renumbering them would change a document already sent and filed.
  if (!inNewSeries(order)) return String(order.number);

  const run = issuing.then(async () => {
    // Re-read inside the chain: an earlier caller may have just taken a
    // number for this very order.
    const fresh = allOrders().find((o) => String(o.id) === String(order.id));
    if (fresh?.invoiceNo) return fresh.invoiceNo;

    const no = formatInvoiceNo(nextInvoiceSeq(allOrders()));
    const updated = await setOrderInvoiceNo(order.id, no);
    upsertOrder(updated);
    return no;
  });
  // Keep the chain alive even if this one fails, or every later issue hangs.
  issuing = run.catch(() => {});
  return run;
}

function invoiceFor(id, maps) {
  const order = allOrders().find((o) => String(o.id) === String(id) || String(o.number) === String(id));
  if (!order) throw Object.assign(new Error("No such order."), { status: 404 });
  return buildInvoice(order, maps || { hsnByProductId: hsnMap(), mrpByProductId: mrpMap() });
}

// What else this customer has ordered.
//
// Shown while an order is being processed, because the decision of whether to
// dispatch a cash-on-delivery parcel depends on it: someone who has taken four
// parcels and refused three is a different proposition from a first-time
// buyer, and that is only visible next to the order being worked on.
//
// Matched on phone number, which is the only identity a guest checkout carries.
app.get("/api/admin/orders/:id/customer", adminDataLimiter, requireAdmin, (req, res) => {
  const all = allOrders();
  const order = all.find((o) => String(o.id) === String(req.params.id));
  if (!order) return res.status(404).json({ error: "No such order." });

  const key = phoneKey(order.billing?.phone);
  if (!key) {
    return res.json({ success: true, phone: "", history: [], summary: null, codBlocked: false });
  }

  const mine = all.filter((o) => phoneKey(o.billing?.phone) === key);
  const { customers } = buildCustomers(mine);
  const summary = customers[0] || null;
  const risky = new Set(codRisks(customers).map((c) => c.phone));

  const history = mine
    .filter((o) => String(o.id) !== String(order.id))
    .sort((a, b) => String(b.dateCreated).localeCompare(String(a.dateCreated)))
    .slice(0, 25)
    .map((o) => ({
      id: o.id,
      number: o.number,
      dateCreated: o.dateCreated,
      status: o.status,
      total: Number(o.total || 0),
      paymentMethod: o.paymentMethodTitle || o.paymentMethod || "",
      isCod: String(o.paymentMethod || "").toLowerCase().includes("cod"),
      isPaid: Boolean(o.datePaid),
      items: (o.lineItems || []).map((li) => li.name).filter(Boolean).slice(0, 6),
    }));

  res.json({
    success: true,
    phone: key,
    history,
    summary,
    atRisk: risky.has(key),
    codBlocked: codRules().blockedPhones.some((b) => b.phone === key),
  });
});

app.get("/api/admin/orders/:id/invoice", adminDataLimiter, requireAdmin, async (req, res) => {
  try {
    const invoice = invoiceFor(req.params.id);
    // `issue=true` is sent when the PDF is actually produced. Merely opening
    // an order to look at it must not consume a number, or the series grows
    // gaps for every order someone glances at.
    if (req.query.issue === "true" && !invoice.invoiceNumber) {
      const order = allOrders().find((o) => String(o.id) === String(req.params.id));
      invoice.invoiceNumber = await issueInvoiceNo(order);
    }
    res.json({ success: true, invoice });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error("admin-invoice error:", err.message);
    res.status(status).json({ error: err.message || "Could not build that invoice." });
  }
});

// Many at once, for filing a batch of claims. Capped because each one is a
// full document and the browser has to render them all.
app.post("/api/admin/invoices", adminDataLimiter, requireAdmin, async (req, res) => {
  const ids = Array.isArray(req.body?.orderIds) ? req.body.orderIds : [];
  if (!ids.length) return res.status(400).json({ error: "No orders selected." });
  if (ids.length > 200) {
    return res.status(400).json({ error: "That is more than 200 invoices; narrow the selection." });
  }
  const invoices = [];
  const failed = [];
  const maps = { hsnByProductId: hsnMap(), mrpByProductId: mrpMap() };
  const issue = req.body?.issue === true;
  for (const id of ids) {
    try {
      const invoice = invoiceFor(id, maps);
      if (issue && !invoice.invoiceNumber) {
        const order = allOrders().find((o) => String(o.id) === String(id));
        invoice.invoiceNumber = await issueInvoiceNo(order);
      }
      invoices.push(invoice);
    } catch (err) {
      // One bad order must not lose the other 199.
      failed.push({ id, reason: err.message });
    }
  }
  res.json({ success: true, invoices, failed });
});

app.get("/api/admin/tax/report", adminDataLimiter, requireAdmin, (req, res) => {
  const { from, to } = req.query;
  if (!isIsoDay(from) || !isIsoDay(to) || from > to) {
    return res.status(400).json({ error: "Invalid date range." });
  }
  const { summary, unreconciled, rows } = buildMtr(allOrders(), { from, to, hsnByProductId: hsnMap() });
  res.json({ success: true, summary, unreconciled, lines: rows.length });
});

app.get("/api/admin/tax/export", adminDataLimiter, requireAdmin, (req, res) => {
  const { from, to } = req.query;
  if (!isIsoDay(from) || !isIsoDay(to) || from > to) {
    return res.status(400).json({ error: "Invalid date range." });
  }
  const { csv } = buildMtr(allOrders(), { from, to, hsnByProductId: hsnMap() });
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="MTR_B2C_${from}_to_${to}.csv"`);
  res.send(csv);
});

// ---------------------------------------------------------------------------
// Cash on delivery — when it is offered
// ---------------------------------------------------------------------------

// The products whose COD switch is off. Derived from the local copy, so this
// costs nothing and needs no WordPress call in the checkout path.
function blockedProductIds() {
  return new Set(allProducts().filter((p) => p.codDisabled).map((p) => Number(p.id)));
}

// Public: the checkout reads this to decide whether to offer COD at all.
// Deliberately carries no phone numbers — publishing a list of customers who
// have been refused would be both a privacy problem and useless to the page,
// which only ever needs to ask about the one number in front of it.
app.get("/api/cod-rules", (req, res) => {
  const r = codRules();
  res.setHeader("Cache-Control", "public, max-age=120");
  res.json({
    success: true,
    enabled: r.enabled,
    minOrderValue: r.minOrderValue,
    maxOrderValue: r.maxOrderValue,
    fee: r.fee,
    blockedProductIds: [...blockedProductIds()],
    reminder: checkoutReminderOn(),
  });
});

// Answers one question about one number, so the checkout can say why before
// the customer fills in the rest of the form. Rate limited like any other
// public lookup, and it reveals nothing about a number you do not already have.
app.get("/api/cod-rules/phone", orderLookupLimiter, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ success: true, blocked: isPhoneBlocked(req.query.phone) });
});

app.get("/api/admin/cod-rules", adminDataLimiter, requireAdmin, (req, res) => {
  res.json({ success: true, rules: codRules(), blockedProducts: [...blockedProductIds()].length });
});

app.put("/api/admin/cod-rules", adminWriteLimiter, requireAdmin, (req, res) => {
  try {
    res.json({ success: true, rules: saveCodRules(req.body || {}) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post("/api/admin/cod-rules/block", adminWriteLimiter, requireAdmin, (req, res) => {
  try {
    res.json({ success: true, rules: blockPhone(req.body?.phone, req.body?.reason) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post("/api/admin/cod-rules/unblock", adminWriteLimiter, requireAdmin, (req, res) => {
  try {
    res.json({ success: true, rules: unblockPhone(req.body?.phone) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Banners
// ---------------------------------------------------------------------------

// Public: the storefront reads this on every load, so it stays unauthenticated
// and cacheable.
app.get("/api/banners", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=120");
  res.json({ success: true, banners: activeBanners() });
});

app.get("/api/admin/banners", adminDataLimiter, requireAdmin, (req, res) => {
  res.json({ success: true, banners: listBanners() });
});

app.put("/api/admin/banners", adminWriteLimiter, requireAdmin, (req, res) => {
  try {
    res.json({ success: true, banners: saveBanners(req.body?.banners) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Products — adding stock without opening wp-admin
// ---------------------------------------------------------------------------

// Reports whether file upload is available, so the dashboard can offer the
// right thing rather than failing at the moment someone drops a file.
app.get("/api/admin/products/capabilities", adminDataLimiter, requireAdmin, (req, res) => {
  res.json({ success: true, imageUpload: mediaUploadConfigured(), maxImageBytes: MAX_IMAGE_BYTES });
});

app.get("/api/admin/products/taxonomy", adminDataLimiter, requireAdmin, async (req, res) => {
  try {
    const [categories, brands] = await Promise.all([listTaxonomy("categories"), listTaxonomy("brands")]);
    res.json({ success: true, categories, brands });
  } catch (err) {
    console.error("admin-taxonomy error:", err.message);
    res.status(502).json({ error: "Could not load categories and brands." });
  }
});

// The repair queue: published products the storefront refuses to show.
app.get("/api/admin/products/incomplete", adminDataLimiter, requireAdmin, async (req, res) => {
  try {
    const need = ["image", "description", "price", "any"].includes(req.query.need) ? req.query.need : "any";
    const result = await listProductsNeedingWork({
      page: Number(req.query.page) || 1,
      perPage: Number(req.query.perPage) || 20,
      need,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("admin-incomplete-products error:", err.message);
    res.status(502).json({ error: "Could not load products from WooCommerce." });
  }
});

// Cash on delivery across many products at once — "every product over ₹2,000"
// rather than one switch at a time.
app.post("/api/admin/products/cod", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const { productIds, codDisabled } = req.body || {};
    const result = await setCodForProducts(productIds, Boolean(codDisabled));
    for (const p of result.products) upsertProduct(p);
    res.json({ success: true, updated: result.updated, codDisabled: Boolean(codDisabled) });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("admin-bulk-cod error:", err.message);
    res.status(status).json({ error: err.message || "Could not change those products." });
  }
});

// The tax report already treats a blank code as 3004; this writes it down, so
// the catalogue agrees with the return instead of relying on a fallback.
app.post("/api/admin/products/hsn", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const { productIds, hsn } = req.body || {};
    const result = await setHsnForProducts(productIds, hsn ?? DEFAULT_HSN);
    for (const p of result.products) upsertProduct(p);
    res.json({ success: true, updated: result.updated });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("admin-bulk-hsn error:", err.message);
    res.status(status).json({ error: err.message || "Could not change those products." });
  }
});

// Stock across many products — "everything from this brand is out" is the
// instruction someone actually has after a supplier calls.
// ---------------------------------------------------------------------------
// Categories and brands
// ---------------------------------------------------------------------------
//
// Managed here rather than in wp-admin, which is the whole point of this
// dashboard. Images go through the same staging as product photos, so no
// WordPress login is involved.

const TAXONOMIES = new Set(["categories", "brands"]);

function taxonomyKind(req, res) {
  const kind = String(req.params.kind || "");
  if (!TAXONOMIES.has(kind)) {
    res.status(404).json({ error: "Unknown taxonomy." });
    return null;
  }
  return kind;
}

app.get("/api/admin/taxonomy/:kind", adminDataLimiter, requireAdmin, async (req, res) => {
  const kind = taxonomyKind(req, res);
  if (!kind) return;
  try {
    res.json({ success: true, terms: await listTaxonomy(kind) });
  } catch (err) {
    console.error("admin-taxonomy-list error:", err.message);
    res.status(502).json({ error: `Could not load ${kind}.` });
  }
});

app.post("/api/admin/taxonomy/:kind", adminWriteLimiter, requireAdmin, async (req, res) => {
  const kind = taxonomyKind(req, res);
  if (!kind) return;
  try {
    res.json({ success: true, term: await createTerm(kind, req.body || {}) });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("admin-taxonomy-create error:", err.message);
    res.status(status).json({ error: err.message || "Could not create that." });
  }
});

app.patch("/api/admin/taxonomy/:kind/:id", adminWriteLimiter, requireAdmin, async (req, res) => {
  const kind = taxonomyKind(req, res);
  if (!kind) return;
  try {
    res.json({ success: true, term: await updateTerm(kind, req.params.id, req.body || {}) });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("admin-taxonomy-update error:", err.message);
    res.status(status).json({ error: err.message || "Could not save that." });
  }
});

// Deleting a term is final — WooCommerce gives a taxonomy no trash. The
// products survive and simply lose the label.
app.delete("/api/admin/taxonomy/:kind/:id", adminWriteLimiter, requireAdmin, async (req, res) => {
  const kind = taxonomyKind(req, res);
  if (!kind) return;
  try {
    res.json({ success: true, removed: await deleteTerm(kind, req.params.id) });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("admin-taxonomy-delete error:", err.message);
    res.status(status).json({ error: err.message || "Could not delete that." });
  }
});

// ---------------------------------------------------------------------------
// The catalogue as a spreadsheet
// ---------------------------------------------------------------------------

app.get("/api/admin/catalogue/export", adminDataLimiter, requireAdmin, (req, res) => {
  const csv = productsToCsv(allProducts());
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="products-${new Date().toISOString().slice(0, 10)}.csv"`);
  // Excel reads a file as the local codepage without this, which mangles any
  // accented or non-Latin product name.
  res.send("\uFEFF" + csv);
});

// Importing is a bulk write over a live catalogue, so it happens in two steps.
// Without `apply` nothing is written and the caller is told what would be —
// how many updates, how many new products, and every row that could not be
// read. Nobody should discover what a spreadsheet did by looking at the shop
// afterwards.
app.post("/api/admin/catalogue/import", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const { csv, apply } = req.body || {};
    if (typeof csv !== "string" || !csv.trim()) {
      return res.status(400).json({ error: "No file contents received." });
    }
    const { rows, errors } = csvToProducts(csv);
    const existing = allProducts();
    const { updates, creations } = planImport(rows, existing);

    // A new product WooCommerce will accept needs a name.
    const nameless = creations.filter((c) => !c.change.name).map((c) => c.line);
    const creatable = creations.filter((c) => c.change.name);

    const [cats, brands] = await Promise.all([
      listTaxonomy("categories").catch(() => []),
      listTaxonomy("brands").catch(() => []),
    ]);
    const taxonomyIds = {
      categories: Object.fromEntries(cats.map((c) => [c.name.toLowerCase(), c.id])),
      brands: Object.fromEntries(brands.map((b) => [b.name.toLowerCase(), b.id])),
    };
    const known = new Set([...Object.keys(taxonomyIds.categories), ...Object.keys(taxonomyIds.brands)]);
    const unknownNames = [...new Set(
      rows.flatMap((r) => [...(r.change.categoryNames || []), ...(r.change.brandNames || [])])
        .filter((n) => !known.has(n.toLowerCase())),
    )];

    const plan = {
      willUpdate: updates.length,
      willCreate: creatable.length,
      errors: [
        ...errors,
        ...nameless.map((line) => ({ line, reason: "A new product needs a name." })),
        ...unknownNames.map((n) => ({ line: null, reason: `No category or brand called "${n}" — it will be left off.` })),
      ],
      sample: [...updates.slice(0, 5), ...creatable.slice(0, 5)].map((r) => ({
        line: r.line,
        action: r.productId ? "update" : "create",
        id: r.productId || null,
        name: r.change.name || r.was?.name || "",
        fields: Object.keys(r.change),
      })),
    };

    if (!apply) return res.json({ success: true, applied: false, ...plan });

    const result = await applyImport({ updates, creations: creatable, taxonomyIds });
    for (const p of result.products) upsertProduct(p);
    res.json({
      success: true,
      applied: true,
      ...plan,
      updated: result.updated,
      created: result.created,
      failures: result.failures,
    });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("admin-catalogue-import error:", err.message);
    res.status(status).json({ error: err.message || "Could not import that file." });
  }
});

// Deleting products. They go to the WooCommerce trash and can be restored
// from wp-admin; past orders and their invoices are unaffected, because
// WooCommerce keeps a snapshot of the product on the order line.
app.post("/api/admin/products/delete", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const { productIds } = req.body || {};
    const result = await deleteProducts(productIds);
    removeProducts(result.products.map((p) => p.id));
    res.json({ success: true, deleted: result.deleted, failed: result.failed });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("admin-delete-products error:", err.message);
    res.status(status).json({ error: err.message || "Could not delete those products." });
  }
});

app.post("/api/admin/products/stock", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const { productIds, mode, quantity } = req.body || {};
    const result = await setStockForProducts(productIds, mode, quantity);
    for (const p of result.products) upsertProduct(p);
    res.json({ success: true, updated: result.updated, mode });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("admin-bulk-stock error:", err.message);
    res.status(status).json({ error: err.message || "Could not change those products." });
  }
});

app.post("/api/admin/products/image", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const { base64, filename, contentType, productName, altText } = req.body || {};
    const image = await uploadProductImage({ base64, filename, contentType, productName, altText });
    res.json({ success: true, image });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("admin-image-upload error:", err.message);
    res.status(status).json({ error: err.message || "Could not upload that image." });
  }
});

app.post("/api/admin/products", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const product = await createWooProduct(req.body || {});
    upsertProduct(product);
    res.json({ success: true, product });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("admin-create-product error:", err.message);
    res.status(status).json({ error: err.message || "Could not create the product." });
  }
});

app.patch("/api/admin/products/:id", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const product = await updateWooProduct(req.params.id, req.body || {});
    upsertProduct(product);
    res.json({ success: true, product });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("admin-update-product error:", err.message);
    res.status(status).json({ error: err.message || "Could not save the product." });
  }
});

app.post("/api/admin/orders/:id/notes", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const { note, customerNote } = req.body || {};
    if (!note || !String(note).trim()) {
      return res.status(400).json({ error: "Note can't be empty." });
    }
    const created = await addWooOrderNote(req.params.id, String(note).trim(), {
      customerNote: Boolean(customerNote),
    });
    res.json({ success: true, note: created });
  } catch (err) {
    console.error("admin-add-note error:", err.message);
    res.status(502).json({ error: "Could not save the note." });
  }
});

// --- Customer accounts -------------------------------------------------------

// The buyer's own number, when the one at the delivery address is someone
// else's. Returns the customer to use, or null when that number is unusable.
function withAccountPhone(customer) {
  if (!customer?.accountPhone) return customer;
  const accountPhone = mobile(customer.accountPhone);
  return accountPhone ? { ...customer, accountPhone } : null;
}
const buyerPhone = (customer) => customer?.accountPhone || customer?.phone;

// The local copy of the order book is refreshed every ten minutes; someone who
// has just ordered looks straight away.
function showInAccount(orderId) {
  if (!loginOn()) return;
  getAdminOrder(orderId).then(upsertOrder).catch((err) => console.error(`account: order ${orderId} not read back: ${err.message}`));
}

// Every visit asks this once, and many phones share one mobile-network address.
const accountLimiter = createRateLimiter({
  windowMs: FIFTEEN_MIN,
  max: 1000,
  message: "Too many requests. Please wait a few minutes and try again.",
});
const loginLimiter = createRateLimiter({
  windowMs: FIFTEEN_MIN,
  max: 30,
  message: "Too many attempts. Please wait a few minutes and try again.",
});

function accountError(res, label, err) {
  if (!err.status) console.error(`${label} error:`, err.message);
  res.status(err.status || 502).json({ error: err.status ? err.message : "Something went wrong. Please try again." });
}

app.use("/api/account", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store, private");
  if (!loginOn() && req.method !== "GET") return res.status(503).json({ error: "Sign-in isn't available at the moment." });
  next();
});

// Also how the site finds out whether sign-in is offered at all.
app.get("/api/account", accountLimiter, (req, res) => {
  const session = sessionOf(req);
  res.json({ on: loginOn(), emailOn: emailLoginOn(), ...(session ? myAccount(session) : { signedIn: false }) });
});

app.post("/api/account/otp", loginLimiter, async (req, res) => {
  try {
    const dest = destination(req.body?.to);
    if (!dest || (dest.via === "email" && !emailLoginOn())) {
      return res.status(400).json({
        error: emailLoginOn() ? "Enter a 10-digit mobile number or an email address." : "Enter a 10-digit mobile number.",
      });
    }
    // Sent to anyone who asks, customer or not, so it says nothing about who is.
    res.json({ via: dest.via, to: dest.to, ...(await sendLoginOtp(dest)) });
  } catch (err) {
    accountError(res, "account-otp", err);
  }
});

app.post("/api/account/verify", loginLimiter, async (req, res) => {
  try {
    const session = checkLoginOtp(req.body?.id, req.body?.code);
    setSession(req, res, session);
    res.json({ on: true, emailOn: emailLoginOn(), ...myAccount(session) });
  } catch (err) {
    accountError(res, "account-verify", err);
  }
});

const profiles = createProfiles();
const myAccount = (session) => accountView(allOrders(), session, { payLinks: payLinksOn(), profile: profiles.get(session) });

const profileLimiter = createRateLimiter({
  windowMs: FIFTEEN_MIN,
  max: 60,
  message: "Too many changes. Please wait a few minutes and try again.",
});

// Name and saved addresses. Each answers with the whole account, so the page
// shows exactly what was stored.
function profileRoute(change) {
  return (req, res) => {
    const session = sessionOf(req);
    if (!session) return res.status(401).json({ error: "Please sign in again." });
    try {
      change(session, req);
      res.json({ on: true, emailOn: emailLoginOn(), ...myAccount(session) });
    } catch (err) {
      accountError(res, "account-profile", err);
    }
  };
}
app.post("/api/account/name", profileLimiter, profileRoute((session, req) => profiles.setName(session, req.body?.name)));
app.post("/api/account/addresses", profileLimiter, profileRoute((session, req) => profiles.saveAddress(session, req.body || {})));
app.post("/api/account/addresses/:id/delete", profileLimiter, profileRoute((session, req) => profiles.removeAddress(session, req.params.id)));

// "Pay online" on a COD order in My Account. The sign-in proves whose order it
// is; the link is made only now, and without an SMS, as they are paying here.
app.post("/api/account/orders/:number/pay", loginLimiter, async (req, res) => {
  try {
    const session = sessionOf(req);
    if (!session) return res.status(401).json({ error: "Please sign in again." });
    if (!payLinksOn()) return res.status(409).json({ error: "Online payment isn't available for this order. You can pay cash on delivery." });
    const order = ordersFor(allOrders(), session).find((o) => String(o.number) === String(req.params.number));
    if (!order) return res.status(404).json({ error: "We couldn't find this order in your account." });
    const { url, amount } = await payLinks.linkFor(order.id, { quiet: true });
    res.json({ url, amount });
  } catch (err) {
    if (err.status === 409) return res.status(409).json({ error: err.message });
    console.error("account-pay error:", err.message);
    res.status(502).json({ error: "We couldn't open the payment page. Please try again in a minute." });
  }
});

app.post("/api/account/logout", (req, res) => {
  setSession(req, res, null);
  res.json({ success: true });
});

// Step 1 (online payment): price the cart from live WooCommerce data, apply
// any coupon, create a Razorpay order for the trusted total, cache the quote.
app.post("/api/create-payment", orderCreationLimiter, async (req, res) => {
  try {
    const { items, couponCode, attribution } = req.body;
    const customer = withAccountPhone(req.body.customer);
    if (customer === null) return res.status(400).json({ error: "Please enter a valid 10-digit account number." });
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "Cart is empty" });
    }
    if (items.length > MAX_CART_ITEMS) {
      return res.status(400).json({ error: "Too many items in cart" });
    }

    let priced;
    try {
      priced = await priceCartItems(items);
    } catch (priceErr) {
      // Product-availability errors (out of stock, no longer purchasable) are
      // safe and useful to show the customer directly — unlike the generic
      // 500 below, this tells them exactly what to remove from their cart.
      return res.status(400).json({ error: priceErr.message });
    }
    const coupon = couponCode ? validateCoupon(couponCode, priced.subtotal) : { valid: false, discount: 0 };
    const discounted = Math.max(priced.subtotal - (coupon.valid ? coupon.discount : 0), 0);
    const shippingFee = computeShippingFee(discounted);
    const total = discounted + shippingFee;

    if (total <= 0) return res.status(400).json({ error: "Invalid order total" });

    const razorpayOrder = await razorpay.orders.create({
      amount: Math.round(total * 100), // paise
      currency: "INR",
      receipt: `sba_${Date.now()}`,
    });

    const quote = { priced, coupon, shippingFee, total };
    quoteCache.set(razorpayOrder.id, quote);
    // Written to disk before the customer leaves for their UPI app, so the
    // webhook can finish the order even if they never come back.
    savePending(razorpayOrder.id, { quote, customer, attribution });

    res.json({
      razorpayOrderId: razorpayOrder.id,
      amount: total,
      currency: "INR",
      keyId: process.env.RAZORPAY_KEY_ID,
    });
  } catch (err) {
    console.error("create-payment error:", err.message);
    res.status(500).json({ error: "Could not start payment. Please try again." });
  }
});

// Step 2 (online payment): verify Razorpay's signature, then create the real
// WooCommerce order using the cached, trusted quote (never the client's).
app.post("/api/verify-payment", orderCreationLimiter, async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, customer, items, couponCode, attribution } = req.body;

    const expected = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    // Constant-time comparison — a plain !== leaks timing information that
    // could theoretically help an attacker forge a valid signature byte by
    // byte. Guard the length check too, since timingSafeEqual throws (rather
    // than just returning false) if the buffers differ in size.
    const signatureValid =
      typeof razorpay_signature === "string" &&
      razorpay_signature.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(razorpay_signature));

    if (!signatureValid) {
      return res.status(400).json({ error: "Payment verification failed" });
    }

    if (Array.isArray(items) && items.length > MAX_CART_ITEMS) {
      return res.status(400).json({ error: "Too many items in cart" });
    }

    const { order, duplicate } = await ensureOrderForPayment({
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      fallback: { customer, items, couponCode, attribution },
    });

    res.json({
      success: true,
      orderId: order.id,
      orderNumber: order.number,
      total: order.total,
      ...(duplicate ? { duplicate: true } : {}),
    });
  } catch (err) {
    // The customer's card has already been charged at this point, so this line
    // is the only record that money came in without an order behind it. Log it
    // loudly enough to be found when reconciling against Razorpay.
    console.error(
      `verify-payment error: ORDER NOT RECORDED for razorpay_payment_id=${req.body?.razorpay_payment_id} ` +
      `razorpay_order_id=${req.body?.razorpay_order_id}: ${err.message}`
    );
    res.status(500).json({ error: "Payment succeeded but we couldn't record your order. Please contact us with your payment ID." });
  }
});

// What a COD cart comes to, and whether it may be paid on delivery at all.
async function quoteCod({ items, couponCode, phone }) {
  const priced = await priceCartItems(items);
  const coupon = couponCode ? validateCoupon(couponCode, priced.subtotal) : { valid: false, discount: 0 };
  const discounted = Math.max(priced.subtotal - (coupon.valid ? coupon.discount : 0), 0);
  const shippingFee = computeShippingFee(discounted);
  const collectable = discounted + shippingFee;

  // All three rules, checked here rather than trusted from the browser. The
  // checkout hides the option; this is what stops an order being created.
  const verdict = codAvailability({
    collectable,
    items: priced.items,
    phone,
    blockedProductIds: new Set(allProducts().filter((p) => p.codDisabled).map((p) => Number(p.id))),
  });
  return { priced, coupon, shippingFee, verdict, total: collectable + codRules().fee };
}

// Texts the customer a code before a COD order. `required: false` tells the
// checkout to place the order straight away, which is also the answer to every
// problem here: if the cart itself is at fault, the order call says so.
app.post("/api/cod-otp", otpLimiter, async (req, res) => {
  try {
    // `phone` gets the code; `deliveryPhone` is only checked against the rules.
    const { items, couponCode, phone, deliveryPhone, id } = req.body || {};
    if (!codOtpOn()) return res.json({ required: false });

    let amount = liveOtp(id, phone)?.amount;
    if (amount === undefined) {
      if (!Array.isArray(items) || !items.length || items.length > MAX_CART_ITEMS) return res.json({ required: false });
      const quote = await quoteCod({ items, couponCode, phone: [phone, deliveryPhone] });
      if (!quote.verdict.allowed) return res.json({ required: false });
      amount = quote.total;
    }
    const otp = await requestOtp({ id, phone, amount });
    res.json(otp ? { required: true, ...otp } : { required: false });
  } catch (err) {
    console.error("cod-otp error:", err.message);
    res.json({ required: false });
  }
});

// Cash on Delivery: no Razorpay involved, but still price from live data —
// never trust a client-submitted total for the amount collected on delivery.
app.post("/api/cod-order", orderCreationLimiter, async (req, res) => {
  let otpRecord = null;
  let phoneVerified = false;
  try {
    const { items, couponCode, attribution, otp } = req.body;
    const customer = withAccountPhone(req.body.customer);
    if (customer === null) return res.status(400).json({ error: "Please enter a valid 10-digit account number." });
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "Cart is empty" });
    }
    if (items.length > MAX_CART_ITEMS) {
      return res.status(400).json({ error: "Too many items in cart" });
    }

    const phoneCheck = codOtpOn();
    if (phoneCheck) {
      const check = checkOtp(otp, buyerPhone(customer));
      if (!check.ok) return res.status(400).json({ error: check.error, code: check.code });
      if (check.order) return res.json({ success: true, ...check.order });
      phoneVerified = check.verified;
      // Held until this attempt ends, so two taps can't place two orders.
      if (check.record) {
        otpRecord = check.record;
        otpRecord.busy = true;
      }
    }

    let quote;
    try {
      quote = await quoteCod({ items, couponCode, phone: [customer?.phone, buyerPhone(customer)] });
    } catch (priceErr) {
      return res.status(400).json({ error: priceErr.message });
    }
    const { priced, coupon, shippingFee, verdict } = quote;
    if (!verdict.allowed) {
      return res.status(400).json({ error: verdict.reason });
    }

    const order = await createWooOrder({
      pricedItems: priced,
      customer,
      paymentMethod: "cod",
      paymentTitle: "Cash on Delivery",
      setPaid: false,
      status: "processing",
      shippingFee,
      codFee: codRules().fee,
      coupon,
      attribution,
      metaData: [
        { key: "cod_fee", value: String(codRules().fee) },
        ...(phoneCheck ? [{ key: "_sba_phone_verified", value: phoneVerified ? "yes" : "no" }] : []),
      ],
    });

    const placed = { orderId: order.id, orderNumber: order.number, total: order.total };
    if (otpRecord) otpRecord.order = placed;
    orderSms(order.id, "confirmed", liveOrders);
    payLinks.offer(order.id);
    showInAccount(order.id);
    // They have just entered a code from this phone, so a second one to sign in
    // would be pointless. Never replaces someone already signed in.
    const signedIn = loginOn() && phoneVerified && otp?.keep === true && !sessionOf(req);
    if (signedIn) setSession(req, res, { phone: mobile(buyerPhone(customer)) });
    res.json({ success: true, ...placed, ...(signedIn ? { signedIn } : {}) });
  } catch (err) {
    // A COD order has no second chance. An online payment that fails here is
    // still rescued by Razorpay's webhook, but nothing calls back for COD — if
    // WooCommerce is slow or down, the customer just sees an error and the
    // order is gone, with no record that they ever tried. Park the details so
    // the order can be placed by hand instead of being lost.
    const reference = `cod_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    savePending(reference, {
      quote: null,
      customer: req.body?.customer,
      attribution: req.body?.attribution,
    });
    console.error(
      `cod-order error: ORDER NOT RECORDED ref=${reference} ` +
      `phone=${normalizePhone(req.body?.customer?.phone)} items=${JSON.stringify(req.body?.items)}: ${err.message}`
    );
    res.status(500).json({ error: "Could not place your order. Please try again." });
  } finally {
    if (otpRecord) otpRecord.busy = false;
  }
});

function normalizePhone(v) {
  return String(v || "").replace(/\D/g, "").slice(-10);
}
function normalizeEmail(v) {
  return String(v || "").trim().toLowerCase();
}

// Real, current order status — lets the storefront's "My Orders" reflect
// whatever's actually true in WooCommerce (e.g. an order you marked
// Completed or Cancelled from wp-admin), instead of freezing at whatever
// status it had at checkout time.
//
// WooCommerce order IDs are small sequential numbers, so this endpoint must
// never return full order details (name, phone, address) on ID alone — that
// would let anyone enumerate every order ever placed. The caller has to also
// supply the phone or email used on that order; only requests to your own
// storefront pass one automatically (it's stored with the order locally), a
// guest looking their own order up types it in manually.
app.get("/api/order/:id", orderLookupLimiter, async (req, res) => {
  try {
    const order = await getWooOrder(req.params.id);
    const contact = req.query.contact;
    const matches =
      contact &&
      (normalizeEmail(contact) === normalizeEmail(order.billing?.email) ||
        (normalizePhone(contact).length === 10 && normalizePhone(contact) === normalizePhone(order.billing?.phone)));

    if (!matches) {
      // Same message as "doesn't exist" — never confirm an order ID is real
      // to a request that hasn't proven it owns it.
      return res.status(404).json({ error: "Order not found" });
    }

    res.json({ success: true, order });
  } catch (err) {
    console.error("get-order error:", err.message);
    res.status(404).json({ error: "Order not found" });
  }
});

// Orders read live and written back, for the courier and SMS code.
const liveOrders = {
  load: getAdminOrder,
  save: async (id, changes) => {
    const order = await updateWooOrder(id, changes);
    upsertOrder(order);
    return order;
  },
  note: (id, text) => addWooOrderNote(id, text),
};

// --- Paying a cash-on-delivery order online ----------------------------------

const payLinks = createPayLinks({ razorpay, wc: liveOrders, siteUrl: process.env.SITE_URL || undefined });

// Changing an order's items from the admin page, until a courier is booked.
const orderEdits = createOrderEdits({
  wc: liveOrders, razorpay, payLinks, priceProducts: priceCartItems,
  rules: { freeAbove: FREE_SHIPPING_THRESHOLD, deliveryFee: SHIPPING_FEE },
  siteUrl: process.env.SITE_URL || undefined,
});
app.post("/api/admin/orders/:id/items/preview", adminDataLimiter, requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, ...(await orderEdits.preview(req.params.id, req.body?.lines)) });
  } catch (err) {
    courierError(res, "order-edit-preview", err);
  }
});
app.post("/api/admin/orders/:id/items", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, ...(await orderEdits.apply(req.params.id, req.body?.lines)) });
  } catch (err) {
    courierError(res, "order-edit", err);
  }
});
app.post("/api/admin/orders/:id/top-up/check", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const order = await getAdminOrder(req.params.id);
    if (!order.topUp?.id) return res.status(404).json({ error: "This order has no extra-payment link." });
    const result = await orderEdits.topUpPaid(order.topUp.id);
    res.json({ success: true, paid: Boolean(result?.paid), order: result?.order || order });
  } catch (err) {
    courierError(res, "top-up-check", err);
  }
});
setInterval(() => payLinks.sweep(allOrders()), 10 * 60 * 1000).unref();

// --- Reminder texts and "bought together" ------------------------------------

const reminders = createReminders({ wc: liveOrders, orders: allOrders, syncedAt: () => storeStatus().syncedAt?.orders || 0 });
setInterval(() => reminders.sweep(), 10 * 60 * 1000).unref();

// The website reports a mobile number typed at checkout, with the basket, so a
// basket left behind can be followed up once. Says nothing back either way.
app.post("/api/checkout-started", orderLookupLimiter, (req, res) => {
  try {
    if (checkoutReminderOn()) reminders.checkoutStarted({ phone: req.body?.phone, items: req.body?.items });
  } catch {
    // Never matters to the customer.
  }
  res.json({ success: true });
});

// Worked out from the local order copy at most once an hour.
let together = { at: 0, map: {} };
app.get("/api/bought-together", (req, res) => {
  if (Date.now() - together.at > 60 * 60 * 1000 && allOrders().length) {
    together = { at: Date.now(), map: boughtTogether(allOrders()) };
  }
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.json({ success: true, together: together.map });
});

// A tap on "Add all to cart" in that box, counted for the admin report.
app.post("/api/bought-together/added", orderLookupLimiter, (req, res) => {
  reminders.log.add("together_add");
  res.json({ success: true });
});

app.get("/api/admin/reminders/report", adminDataLimiter, requireAdmin, (req, res) => {
  const { from, to } = req.query;
  if (!isIsoDay(from) || !isIsoDay(to) || from > to) return res.status(400).json({ error: "Choose a valid date range." });
  res.json({
    success: true,
    on: { reorder: reorderOn(), checkout_reminder: checkoutReminderOn() },
    ...reminderReport(allOrders(), reminders.log.rows, { from, to }),
  });
});

// For the "order placed" page. Like the lookup above, an order number alone is
// not enough. `available: false` simply means the offer isn't shown.
app.post("/api/order/:id/pay-link", orderLookupLimiter, async (req, res) => {
  try {
    if (!payLinksOn()) return res.json({ available: false });
    const order = await getAdminOrder(req.params.id);
    const phone = normalizePhone(req.body?.phone);
    if (phone.length !== 10 || phone !== normalizePhone(order.billing?.phone)) return res.json({ available: false });
    const { url, amount, saving } = await payLinks.linkFor(order.id);
    res.json({ available: true, url, amount, saving });
  } catch (err) {
    if (err.status !== 409) console.error("pay-link error:", err.message);
    res.json({ available: false });
  }
});

// Someone tapped the link in our SMS. The code in it is what proves it's theirs.
app.post("/api/pay-link/open", orderLookupLimiter, async (req, res) => {
  const wanted = parseSmsCode(req.body?.p);
  if (!wanted) return res.status(404).json({ error: "This link is not valid." });
  let order;
  try {
    order = await getAdminOrder(wanted.orderId);
  } catch (err) {
    if (!/WooCommerce API 404/.test(err.message)) {
      console.error("pay-link open error:", err.message);
      return res.status(502).json({ error: "Could not open the payment page just now." });
    }
  }
  const found = order && openedLink(order, wanted.code);
  if (!found) return res.status(404).json({ error: "This link is not valid." });
  res.json({ orderNumber: order.number, ...found });
});

// Razorpay sends the customer back to the site with the link's id. It is only a
// hint to look: whether it was paid is read from Razorpay.
app.post("/api/pay-link/confirm", orderLookupLimiter, async (req, res) => {
  const id = String(req.body?.id || "");
  if (!/^plink_[A-Za-z0-9]{6,40}$/.test(id)) return res.status(400).json({ error: "Invalid payment link." });
  try {
    const result = await payLinks.confirm(id);
    res.json({
      paid: Boolean(result?.paid),
      needsCheck: Boolean(result?.issue),
      ...(result?.paid ? { orderNumber: result.order.number, total: result.order.total } : {}),
    });
  } catch (err) {
    console.error(`pay-link confirm error: ${id}: ${err.message || err.error?.description}`);
    res.status(502).json({ error: "Could not check the payment just now." });
  }
});

app.get("/api/admin/pay-links/status", adminDataLimiter, requireAdmin, (req, res) => {
  res.json({ success: true, on: payLinksOn() });
});

app.get("/api/admin/pay-links/report", adminDataLimiter, requireAdmin, (req, res) => {
  const { from, to } = req.query;
  if (!isIsoDay(from) || !isIsoDay(to) || from > to) return res.status(400).json({ error: "Choose a valid date range." });
  res.json({ success: true, on: payLinksOn(), ...payLinkReport(allOrders(), { from, to }) });
});

app.post("/api/admin/orders/:id/pay-link", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, ...(await payLinks.linkFor(req.params.id)) });
  } catch (err) {
    courierError(res, "admin-pay-link", err);
  }
});

// The warning has been dealt with by a person: refunded, or the order corrected.
app.post("/api/admin/orders/:id/pay-link/resolved", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const { payIssue } = await getAdminOrder(req.params.id);
    if (!payIssue.paymentId) return res.status(409).json({ error: "There is no payment to check on this order." });
    res.json({ success: true, order: await liveOrders.save(req.params.id, { payIssue: { ...payIssue, resolved: true } }) });
  } catch (err) {
    courierError(res, "pay-link-resolved", err);
  }
});

// --- SMS ---------------------------------------------------------------------

app.get("/api/admin/sms/status", adminDataLimiter, requireAdmin, (req, res) => {
  res.json({ success: true, configured: smsConfigured(), codOtp: codOtpOn(), orderUpdates: orderSmsOn() });
});

app.get("/api/admin/sms/server-ip", adminDataLimiter, requireAdmin, async (req, res) => {
  const ips = await outboundIps();
  if (!ips.v4 && !ips.v6) return res.status(502).json({ error: "Could not read the server's address. Please try again." });
  res.json({ success: true, ...ips });
});

// One real SMS to a number the admin types, with the switches still off.
app.post("/api/admin/sms/test", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const code = crypto.randomInt(100000, 1000000);
    res.json({ success: true, requestId: await sendSms("codOtp", req.body?.phone, [code, 1]) });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

app.post("/api/admin/orders/:id/sms/delayed", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, order: await delayedSms(req.params.id, req.body?.days, liveOrders) });
  } catch (err) {
    console.error("sms-delayed error:", err.message);
    res.status(err.status || 502).json({ error: err.status ? err.message : "Could not reach WooCommerce. Please try again." });
  }
});

// --- Shiprocket --------------------------------------------------------------

const courierOrders = {
  ...liveOrders,
  save: async (id, changes) => {
    const order = await liveOrders.save(id, changes);
    payLinks.closeIfDone(order);
    if (changes.status) orderSms(order.id, changes.status, liveOrders);
    return order;
  },
};

function courierError(res, label, err) {
  const status = err.status || 502;
  if (status >= 500) console.error(`${label} error:`, err.message);
  // Only our own messages carry a status; anything else may hold internals.
  res.status(status).json({ error: err.status ? err.message : "Could not reach WooCommerce. Please try again." });
}

app.get("/api/admin/courier/status", adminDataLimiter, requireAdmin, (req, res) => {
  res.json({
    success: true,
    connected: shiprocketConfigured(),
    updatesConnected: Boolean(process.env.SHIPROCKET_WEBHOOK_TOKEN),
  });
});

app.post("/api/admin/orders/:id/courier/rates", adminDataLimiter, requireAdmin, async (req, res) => {
  try {
    const parcel = parseParcel(req.body);
    res.json({ success: true, couriers: await courierRates(await getAdminOrder(req.params.id), parcel) });
  } catch (err) {
    courierError(res, "courier-rates", err);
  }
});

// Spends money from the Shiprocket wallet.
app.post("/api/admin/orders/:id/courier/book", adminWriteLimiter, requireAdmin, async (req, res) => {
  try {
    const result = await payLinks.beforeBooking(req.params.id, () => bookShipment(req.params.id, req.body, req.body?.courierId, {
      wc: courierOrders,
      hsnFor: (productId) => getProduct(productId)?.hsn || "",
    }));
    console.log(`shiprocket: order ${result.order.number} booked, ${result.courier} ${result.awb}`);
    res.json({ success: true, ...result });
  } catch (err) {
    courierError(res, "courier-book", err);
  }
});

app.post("/api/admin/orders/:id/courier/label", adminDataLimiter, requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, url: await shipmentLabel(await getAdminOrder(req.params.id)) });
  } catch (err) {
    courierError(res, "courier-label", err);
  }
});

// Shiprocket calls this on every tracking event. Their rules: the address may
// not contain their name or "sr"/"kr", and the answer must be a plain 200, so
// the update is acknowledged first and retried on our side if it fails.
app.post("/api/courier/updates", (req, res) => {
  const secret = process.env.SHIPROCKET_WEBHOOK_TOKEN;
  if (!secret) return res.status(503).json({ error: "Not configured" });
  if (!timingSafeEqualStr(req.headers["x-api-key"], secret)) {
    return res.status(401).json({ error: "Unauthorised" });
  }
  res.json({ ok: true });
  if (req.body?.awb || req.body?.sr_order_id) {
    enqueueUpdate(req.body, () => ({ orders: allOrders(), wc: courierOrders }));
  }
});

// --- asking past customers for offers by email ------------------------------

const consentAsks = createConsentAsks();
const consentLimiter = createRateLimiter({
  windowMs: FIFTEEN_MIN,
  max: 30,
  message: "Too many tries. Please wait a few minutes and try again.",
});

// Pressed on the shop's /email-offers page. The link in the email only opens
// that page; this button press is what records the answer.
app.post("/api/offers/consent", consentLimiter, async (req, res) => {
  const { o, t, answer } = req.body || {};
  if (answer !== "yes" && answer !== "no") return res.status(400).json({ error: "Please choose yes or no." });
  if (!checkConsentToken(o, t)) return res.status(400).json({ error: "This link isn't valid. Please use the link in our email." });
  if (Number(o) === PREVIEW_ORDER) return res.json({ success: true, answer, preview: true });
  try {
    upsertOrder(await updateWooOrder(o, { offersOptIn: { value: answer, source: "email" } }));
    res.json({ success: true, answer });
  } catch (err) {
    console.error("offers-consent error:", err.message);
    res.status(502).json({ error: "Could not save your answer. Please try again." });
  }
});

app.get("/api/admin/offers-consent", adminDataLimiter, requireAdmin, (req, res) => {
  res.json({
    success: true,
    ...consentAsks.status(allOrders()),
    planned: { at: NEW_YEAR_ASK.at, templateId: NEW_YEAR_ASK.templateId, done: consentAsks.planState(NEW_YEAR_ASK) },
  });
});

// Checks once a minute whether the planned send is due. It waits for the
// order copy to be loaded, so nobody is missed for want of a sync.
setInterval(async () => {
  if (!storeStatus().syncedAt?.orders) return;
  try {
    const r = await consentAsks.runPlanned({
      plan: NEW_YEAR_ASK,
      orders: allOrders(),
      siteUrl: process.env.SITE_URL || "https://sbayurveda.com",
    });
    if (!r.skipped) console.log(`offers-consent planned send: sent ${r.sent}, failures ${r.failures.length}`);
  } catch (err) {
    console.error("offers-consent planned send error:", err.message);
  }
}, 60 * 1000).unref();

// Sends the ask. A dry run (the default) sends nothing and says how many it
// would; testTo sends one copy with a preview link that saves nothing.
app.post("/api/admin/offers-consent/send", adminWriteLimiter, requireAdmin, async (req, res) => {
  const { templateId, limit, dryRun = true, testTo } = req.body || {};
  try {
    const result = await consentAsks.sendAsks({
      orders: allOrders(),
      templateId: typeof templateId === "string" ? templateId.trim() : "",
      siteUrl: process.env.SITE_URL || "https://sbayurveda.com",
      limit,
      dryRun: dryRun !== false,
      testTo,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

startStore({ onSynced: topUpInvoiceNumbers });
cleanupMedia();

app.listen(PORT, () => {
  console.log(`SB Ayurveda bridge server listening on :${PORT}`);
  console.log(`pending-order store: ${pendingDir()}`);
  if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
    console.warn(
      "WARNING: RAZORPAY_WEBHOOK_SECRET is not set — the Razorpay webhook is disabled, " +
      "so an order still depends on the customer's browser returning from their payment app."
    );
  }
  // Clear out records for payments that were abandoned and never captured.
  cleanupOld();
  setInterval(cleanupOld, 12 * 60 * 60 * 1000).unref();
});
