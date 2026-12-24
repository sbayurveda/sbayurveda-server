// Shiprocket: courier prices, booking, labels, and delivery updates.
//
// Booking a courier spends money from the Shiprocket wallet, so everything
// here is arranged around one rule: a retry must never buy a second parcel.
// The Shiprocket ids are written onto the WooCommerce order before anything is
// paid for, and a retry asks Shiprocket what it already has before acting.
//
// With the credentials unset, every route reports "not connected" and nothing
// else on the server behaves any differently.

const BASE = process.env.SHIPROCKET_BASE_URL || "https://apiv2.shiprocket.in/v1/external";
const EMAIL = process.env.SHIPROCKET_EMAIL || "";
const PASSWORD = process.env.SHIPROCKET_PASSWORD || "";
const PICKUP = process.env.SHIPROCKET_PICKUP || "Primary";
const FALLBACK_EMAIL = process.env.SELLER_EMAIL || "";
const TIMEOUT_MS = 25000;

export function shiprocketConfigured() {
  return Boolean(EMAIL && PASSWORD);
}

const fail = (status, message) => Object.assign(new Error(message), { status });

// --- talking to Shiprocket ---------------------------------------------------

let token = null; // { value, expiresAt }
let loginInFlight = null;

async function login() {
  const res = await fetch(`${BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) {
    throw fail(502, "Shiprocket refused the sign-in. Check SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD in Hostinger: they must be the API user's, not your normal login.");
  }
  // Tokens last ten days. Renewed a day early rather than on the day.
  token = { value: data.token, expiresAt: Date.now() + 9 * 24 * 60 * 60 * 1000 };
  return token.value;
}

async function getToken() {
  if (token && token.expiresAt > Date.now()) return token.value;
  loginInFlight ||= login().finally(() => { loginInFlight = null; });
  return loginInFlight;
}

// Shiprocket puts the useful half of an error in `errors`, keyed by field.
function errorText(data) {
  const fields = data?.errors && typeof data.errors === "object"
    ? Object.values(data.errors).flat().filter((v) => typeof v === "string")
    : [];
  return (fields.length ? fields.join(" ") : data?.message || "").slice(0, 300);
}

async function call(path, { method = "GET", body } = {}, retried = false) {
  if (!shiprocketConfigured()) throw fail(503, "Shiprocket is not connected yet.");
  const bearer = await getToken();
  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw fail(502, "Shiprocket did not answer in time. Please try again; a parcel already booked will be found, not booked twice.");
  }
  // A 401 means the request was turned away at the door, so repeating it once
  // with a new token cannot act twice.
  if (res.status === 401 && !retried) {
    token = null;
    return call(path, { method, body }, true);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw fail(res.status === 429 ? 429 : 502, `Shiprocket: ${errorText(data) || `error ${res.status}`}`);
  return data;
}

// --- describing the order ----------------------------------------------------

const STATES = {
  AN: "Andaman and Nicobar Islands", AP: "Andhra Pradesh", AR: "Arunachal Pradesh", AS: "Assam",
  BR: "Bihar", CH: "Chandigarh", CT: "Chhattisgarh", CG: "Chhattisgarh", DD: "Daman and Diu",
  DH: "Dadra and Nagar Haveli and Daman and Diu", DN: "Dadra and Nagar Haveli", DL: "Delhi", GA: "Goa",
  GJ: "Gujarat", HR: "Haryana", HP: "Himachal Pradesh", JK: "Jammu and Kashmir", JH: "Jharkhand",
  KA: "Karnataka", KL: "Kerala", LA: "Ladakh", LD: "Lakshadweep", MP: "Madhya Pradesh",
  MH: "Maharashtra", MN: "Manipur", ML: "Meghalaya", MZ: "Mizoram", NL: "Nagaland", OR: "Odisha",
  OD: "Odisha", PY: "Puducherry", PB: "Punjab", RJ: "Rajasthan", SK: "Sikkim", TN: "Tamil Nadu",
  TS: "Telangana", TG: "Telangana", TR: "Tripura", UK: "Uttarakhand", UT: "Uttarakhand",
  UP: "Uttar Pradesh", WB: "West Bengal",
};

const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const round2 = (n) => Math.round(Number(n) * 100) / 100;

export function parseParcel(input = {}) {
  const parcel = {};
  for (const [field, label, min, max] of [
    ["weight", "Weight (kg)", 0.01, 50],
    ["length", "Length (cm)", 0.51, 200],
    ["breadth", "Breadth (cm)", 0.51, 200],
    ["height", "Height (cm)", 0.51, 200],
  ]) {
    const n = Number(input[field]);
    if (!Number.isFinite(n) || n < min || n > max) {
      throw fail(400, `${label} must be between ${min} and ${max}.`);
    }
    parcel[field] = n;
  }
  return parcel;
}

// Cash on delivery only when the cash is genuinely still owed. An unpaid
// online order is refused: shipping it would send goods nobody has paid for.
export function isCodShipment(order) {
  if (order.isPaid) return false;
  if (order.paymentMethod === "cod") return true;
  throw fail(400, "This order has not been paid and is not cash on delivery, so it can't be shipped.");
}

function deliveryAddress(order) {
  const b = order.billing || {};
  const s = order.shipping || {};
  // Taken whole from one address or the other: mixing the two field by field
  // could pair one person's street with another's pin code.
  const a = clean(s.address_1) ? s : b;
  const phone = String(s.phone || b.phone || "").replace(/\D/g, "").slice(-10);
  const out = {
    first: clean(a.first_name || b.first_name),
    last: clean(a.last_name),
    address1: clean(a.address_1),
    address2: clean(a.address_2),
    city: clean(a.city).slice(0, 30),
    state: STATES[clean(a.state).toUpperCase()] || clean(a.state),
    pincode: clean(a.postcode).replace(/\s/g, ""),
    phone,
    email: clean(b.email) || FALLBACK_EMAIL,
  };
  const missing = [];
  if (!out.first) missing.push("name");
  if (!out.address1) missing.push("address");
  if (!out.city) missing.push("city");
  if (!out.state) missing.push("state");
  if (!/^[1-9]\d{5}$/.test(out.pincode)) missing.push("6-digit pin code");
  if (!/^[6-9]\d{9}$/.test(out.phone)) missing.push("10-digit mobile number");
  if (!out.email) missing.push("email");
  if (missing.length) throw fail(400, `Correct the delivery address first. Missing or invalid: ${missing.join(", ")}.`);
  return out;
}

export function buildOrderPayload(order, parcel, { reference, hsnFor = () => "", pickupName = PICKUP } = {}) {
  const a = deliveryAddress(order);
  const items = (order.lineItems || []).filter((i) => i.qty > 0);
  if (!items.length) throw fail(400, "This order has no items to ship.");
  return {
    order_id: String(reference || order.number),
    order_date: String(order.dateCreated || "").slice(0, 16).replace("T", " "),
    pickup_location: pickupName,
    billing_customer_name: a.first,
    billing_last_name: a.last,
    billing_address: a.address1,
    billing_address_2: a.address2,
    billing_city: a.city,
    billing_pincode: Number(a.pincode),
    billing_state: a.state,
    billing_country: "India",
    billing_email: a.email,
    billing_phone: Number(a.phone),
    shipping_is_billing: true,
    order_items: items.map((i) => ({
      name: clean(i.name).slice(0, 200),
      sku: clean(i.sku) || `SBA-${i.productId || i.id}`,
      units: i.qty,
      selling_price: round2((i.total + i.totalTax) / i.qty),
      hsn: hsnFor(i.productId) || undefined,
    })),
    payment_method: isCodShipment(order) ? "COD" : "Prepaid",
    // The order total as it stands, with delivery, the COD fee and any coupon
    // already inside it. This is the amount the courier collects, so it is
    // never rebuilt from parts that could add up to something else.
    sub_total: round2(order.total),
    ...parcel,
  };
}

// --- prices ------------------------------------------------------------------

let pickup = null; // { name, pin } as saved in Shiprocket

// The pickup address as Shiprocket has it. Matching ignores capitals and
// spaces, but bookings must send the name exactly as saved: Shiprocket
// refuses "Primary" for an address saved as "primary" ("Wrong Pickup location
// entered"), even though its price check accepts the pin code either way.
async function pickupAddress() {
  if (pickup) return pickup;
  const data = await call("/settings/company/pickup");
  const all = data?.data?.shipping_address || [];
  const want = clean(PICKUP).toLowerCase();
  const match = all.find((p) => clean(p.pickup_location).toLowerCase() === want) || (all.length === 1 ? all[0] : null);
  if (!match) {
    const names = all.map((p) => `"${p.pickup_location}"`).join(", ") || "none";
    throw fail(502, `Shiprocket has no pickup address named "${PICKUP}". Saved addresses: ${names}.`);
  }
  pickup = { name: String(match.pickup_location), pin: String(match.pin_code) };
  return pickup;
}
const pickupPincode = async () => (await pickupAddress()).pin;

export async function courierRates(order, parcel) {
  const a = deliveryAddress(order);
  const params = new URLSearchParams({
    pickup_postcode: await pickupPincode(),
    delivery_postcode: a.pincode,
    cod: isCodShipment(order) ? "1" : "0",
    declared_value: String(Math.round(order.total)),
    ...Object.fromEntries(Object.entries(parcel).map(([k, v]) => [k, String(k === "weight" ? v : Math.ceil(v))])),
  });
  const data = await call(`/courier/serviceability/?${params}`);
  const recommended = data?.data?.recommended_courier_company_id;
  return (data?.data?.available_courier_companies || [])
    .filter((c) => !Number(c.blocked))
    .map((c) => ({
      id: c.courier_company_id,
      name: c.courier_name,
      price: round2(c.rate ?? Number(c.freight_charge || 0) + Number(c.cod_charges || 0)),
      days: Number(c.estimated_delivery_days) || null,
      etd: c.etd || "",
      rating: Number(c.rating) || null,
      recommended: c.courier_company_id === recommended,
    }))
    .sort((x, y) => x.price - y.price);
}

// --- booking -----------------------------------------------------------------

const SHIPPABLE = ["processing", "on-hold", "shipped"];
const booking = new Set();

export const trackingLink = (awb) => `https://shiprocket.co/tracking/${encodeURIComponent(awb)}`;

// Shiprocket will not reuse an order id, even one that was cancelled, so a
// fresh attempt after a cancellation goes in as 16250-2, then 16250-3.
export function nextReference(number, last) {
  if (!last) return String(number);
  const n = Number(String(last).slice(String(number).length + 1)) || 1;
  return `${number}-${n + 1}`;
}

const isCancelled = (s) => /cancel/i.test(String(s || ""));

// What Shiprocket already holds for an order we created earlier.
async function existingShipment(srOrderId) {
  const { data } = await call(`/orders/show/${srOrderId}`);
  if (!data) throw fail(502, "Shiprocket returned nothing for the earlier booking. Check the order in Shiprocket.");
  const s = Array.isArray(data.shipments) ? data.shipments[0] || {} : data.shipments || {};
  return {
    awb: String(data.awb_data?.awb || s.awb || ""),
    courier: clean(s.courier),
    cancelled: isCancelled(data.status) || isCancelled(s.status),
  };
}

/**
 * Books one parcel.
 *
 * `wc.load(id)` reads the order fresh, `wc.save(id, changes)` writes it back;
 * both return the mapped admin order.
 */
export async function bookShipment(orderId, parcelInput, courierId, { wc, hsnFor } = {}) {
  const key = String(orderId);
  const parcel = parseParcel(parcelInput);
  if (!(Number(courierId) > 0)) throw fail(400, "Choose a courier first.");
  // Two clicks, or two people, on the same order.
  if (booking.has(key)) throw fail(409, "This order is already being booked. Give it a moment.");
  booking.add(key);
  try {
    // Read fresh: the dashboard's copy can be ten minutes old, long enough for
    // an order to have been cancelled or its address corrected.
    const order = await wc.load(orderId);
    if (!SHIPPABLE.includes(order.status)) throw fail(409, `An order that is "${order.status}" can't be booked.`);
    if (order.trackingCode) throw fail(409, `This order already has tracking number ${order.trackingCode}.`);

    let ship = order.shiprocket || {};
    const fingerprint = (o, ref) => JSON.stringify(buildOrderPayload(o, parcel, { reference: ref, hsnFor }));
    fingerprint(order, "check"); // validates before anything is created

    let awb = "";
    let courier = "";
    if (ship.orderId) {
      const found = await existingShipment(ship.orderId);
      if (found.awb && !found.cancelled) {
        // Paid for already; the answer just never reached us.
        awb = found.awb;
        courier = found.courier;
      } else {
        // Created but never paid for. Replaced rather than reused, because the
        // address or weight may have been corrected since and Shiprocket does
        // not let either be edited on an existing order.
        if (!found.cancelled) await call("/orders/cancel", { method: "POST", body: { ids: [Number(ship.orderId)] } });
        ship = { reference: ship.reference };
      }
    }

    if (!awb) {
      const reference = nextReference(order.number, ship.reference);
      const created = await call("/orders/create/adhoc", {
        method: "POST",
        body: buildOrderPayload(order, parcel, { reference, hsnFor, pickupName: (await pickupAddress()).name }),
      });
      if (!created.order_id || !created.shipment_id) {
        throw fail(502, `Shiprocket did not accept the order. ${errorText(created)}`.trim());
      }
      ship = { orderId: String(created.order_id), shipmentId: String(created.shipment_id), reference };
      // Saved before paying. If this write fails we stop here, having spent
      // nothing.
      await wc.save(orderId, { shiprocket: ship });

      const assigned = await call("/courier/assign/awb", {
        method: "POST",
        body: { shipment_id: Number(ship.shipmentId), courier_id: Number(courierId) },
      });
      const d = assigned?.response?.data || {};
      if (Number(assigned.awb_assign_status) !== 1 || !d.awb_code) {
        const why = d.awb_assign_error || errorText(assigned) || "Check the wallet balance and try another courier.";
        throw fail(502, `No courier was booked. ${clean(why).slice(0, 300)}`);
      }
      awb = String(d.awb_code);
      courier = clean(d.courier_name);
    }

    const changes = {
      shiprocket: { ...ship, status: "Booked" },
      tracking: { carrierName: courier || "Shiprocket", trackingCode: awb, carrierUrl: trackingLink(awb), pickedUp: false },
    };
    let saved;
    try {
      saved = await wc.save(orderId, changes);
    } catch (err) {
      console.error(`shiprocket: order ${order.number} booked as ${awb} but not saved: ${err.message}`);
      throw fail(502, `The courier IS booked (tracking number ${awb}) but WooCommerce did not save it. Press Book again: it will pick up this same booking.`);
    }

    let warning = "";
    try {
      const pickup = await call("/courier/generate/pickup", { method: "POST", body: { shipment_id: [Number(ship.shipmentId)] } });
      const date = String(pickup?.response?.pickup_scheduled_date || "").slice(0, 10);
      if (Number(pickup.pickup_status) !== 1) warning = "Booked, but the pickup was not scheduled. Schedule it in Shiprocket.";
      else if (/^\d{4}-\d{2}-\d{2}$/.test(date)) saved = await wc.save(orderId, { tracking: { pickUpDate: date } });
    } catch (err) {
      warning = `Booked, but check the pickup in Shiprocket. (${err.message})`;
    }
    return { order: saved, awb, courier, warning };
  } finally {
    booking.delete(key);
  }
}

export async function shipmentLabel(order) {
  if (!order.shiprocket?.shipmentId || !order.trackingCode) {
    throw fail(400, "Book the courier first, then print the label.");
  }
  const data = await call("/courier/generate/label", {
    method: "POST",
    body: { shipment_id: [Number(order.shiprocket.shipmentId)] },
  });
  if (!/^https:\/\//.test(String(data.label_url || ""))) {
    throw fail(502, clean(data.response) || "Shiprocket has not made the label yet. Try again in a minute.");
  }
  return data.label_url;
}

// --- delivery updates --------------------------------------------------------

const norm = (s) => clean(s).replace(/[_-]+/g, " ").toUpperCase();
const MOVING = /^(PICKED UP|SHIPPED|IN TRANSIT|OUT FOR DELIVERY|REACHED (AT )?DESTINATION( HUB)?|DELAYED|MISROUTED)$/;
const TROUBLE = /^(UNDELIVERED|LOST|DAMAGED|DESTROYED|DISPOSED OFF|PICKUP (ERROR|EXCEPTION)|RTO\b.*)/;

/**
 * Turns one courier update into the changes it implies, or null for none.
 *
 * Statuses only ever move forward: updates arrive late and out of order, and a
 * stray "in transit" must not reopen a delivered order. Delivery does not mark
 * a COD order paid, because Shiprocket pays that cash over days later.
 */
export function planUpdate(order, event) {
  const status = norm(event.current_status || event.shipment_status);
  if (!status) return null;
  const awb = clean(event.awb);
  const known = order.shiprocket || {};
  // A parcel that isn't this order's current one, or a customer's return.
  if (Number(event.is_return) === 1) return null;
  if (awb && order.trackingCode && awb !== order.trackingCode) return null;
  if (norm(known.status) === status) return null;
  if (norm(known.status) === "DELIVERED") return null;

  const changes = { shiprocket: { status: clean(event.current_status || event.shipment_status) } };
  let note = "";

  if (/^CANCEL(L)?ED$/.test(status)) {
    // Cleared so the order can be booked again; the reference stays, because
    // Shiprocket will not accept the same one twice.
    if (!awb || awb !== order.trackingCode) return null;
    changes.shiprocket = { status: "Cancelled", orderId: "", shipmentId: "" };
    changes.tracking = { carrierName: "", trackingCode: "", carrierUrl: "", pickUpDate: "", pickedUp: false };
    note = `Shiprocket: booking ${awb} was cancelled. The order can be booked again.`;
    return { changes, note };
  }

  // Booked from Shiprocket's own screen rather than from here.
  if (awb && !order.trackingCode) {
    changes.tracking = { carrierName: clean(event.courier_name) || "Shiprocket", trackingCode: awb, carrierUrl: trackingLink(awb) };
  }
  if (status === "DELIVERED") {
    changes.tracking = { ...changes.tracking, pickedUp: true };
    if (["processing", "on-hold", "shipped"].includes(order.status)) changes.status = "delivered";
  } else if (MOVING.test(status)) {
    changes.tracking = { ...changes.tracking, pickedUp: true };
    if (["processing", "on-hold"].includes(order.status)) changes.status = "shipped";
  } else if (TROUBLE.test(status)) {
    note = `Shiprocket: ${clean(event.current_status || event.shipment_status)} (${awb || order.trackingCode}). Needs attention.`;
  }
  return { changes, note };
}

// The tracking number first, because it is unique to one parcel.
export function findOrderForUpdate(orders, event) {
  const awb = clean(event.awb);
  const srId = clean(event.sr_order_id);
  return (
    (awb && orders.find((o) => o.trackingCode === awb)) ||
    (srId && orders.find((o) => o.shiprocket?.orderId === srId)) ||
    null
  );
}

export async function applyUpdate(event, { orders, wc }) {
  const match = findOrderForUpdate(orders, event);
  if (!match) return { ignored: "no matching order" };
  const order = await wc.load(match.id);
  const plan = planUpdate(order, event);
  if (!plan) return { ignored: "nothing new" };
  try {
    await wc.save(order.id, plan.changes);
  } catch (err) {
    // WooCommerce without the shipped/delivered snippet rejects the status.
    // The tracking is still worth keeping.
    if (!plan.changes.status || err.status !== 400) throw err;
    const { status: _status, ...rest } = plan.changes;
    await wc.save(order.id, rest);
  }
  if (plan.note) await wc.note(order.id, plan.note);
  return { orderId: order.id, ...plan };
}

// One at a time and in arrival order, so two updates for the same parcel can't
// read the same starting point and overwrite each other.
let queue = Promise.resolve();
export function enqueueUpdate(event, deps, delays = [0, 5000, 30000]) {
  const job = queue.then(async () => {
    for (const [i, ms] of delays.entries()) {
      if (ms) await new Promise((r) => setTimeout(r, ms));
      try {
        return await applyUpdate(event, deps());
      } catch (err) {
        console.error(`shiprocket update for ${clean(event.awb)} failed (try ${i + 1}): ${err.message}`);
      }
    }
    return { failed: true };
  });
  queue = job.catch(() => {});
  return job;
}

// Test seam.
export function _reset() {
  token = null;
  pickup = null;
  booking.clear();
}
