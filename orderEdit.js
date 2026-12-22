/**
 * Changing the items of an order after it was placed, from the admin page.
 *
 * Allowed until a courier is booked. Items already on the order keep the price
 * the customer was charged; new ones are priced as checkout would price them
 * today. Delivery follows the same rule as checkout; the COD fee and any
 * discount stay as they were.
 *
 * A paid order that comes to less needs a refund, which the shop makes in
 * Razorpay; one that comes to more gets a link for the difference. That link
 * is marked as such, so the code that settles COD links never touches it.
 */

const EDITABLE = ["pending", "processing", "on-hold"];
const MAX_QTY = 99;
const round = (n) => Math.round(n * 100) / 100;
const fail = (status, message) => Object.assign(new Error(message), { status });

/** Why this order's items can't be changed, or "" if they can. */
export function reasonNotEditable(order) {
  if (order.trackingCode) return "A courier is already booked for this order. Cancel the shipment first to change the items.";
  if (!EDITABLE.includes(order.status)) return `The order is "${order.status}", so its items can't be changed.`;
  return "";
}

/** The wanted list, checked and with each product only once. */
export function cleanLines(order, lines) {
  if (!Array.isArray(lines) || !lines.length) throw fail(400, "An order needs at least one item. To drop everything, cancel the order instead.");
  if (lines.length > 50) throw fail(400, "Too many items.");
  const byLine = new Map(order.lineItems.map((li) => [String(li.id), li]));
  const out = [];
  const seen = new Map();
  for (const raw of lines) {
    const qty = Number(raw?.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) throw fail(400, `Quantity must be a whole number from 1 to ${MAX_QTY}.`);
    if (raw.lineId != null) {
      const li = byLine.get(String(raw.lineId));
      if (!li) throw fail(400, "One of the items is no longer on this order. Reload it and try again.");
      out.push({ lineId: li.id, productId: li.productId, qty, name: li.name });
      continue;
    }
    const productId = Number(raw.productId);
    if (!Number.isInteger(productId) || productId < 1) throw fail(400, "Choose a product to add.");
    // Adding something already on the order raises its quantity instead.
    const existing = out.find((l) => l.productId === productId) || seen.get(productId);
    if (existing) { existing.qty = Math.min(MAX_QTY, existing.qty + qty); continue; }
    const line = { productId, qty };
    seen.set(productId, line);
    out.push(line);
  }
  return out;
}

/**
 * What the order will look like. `prices` maps a new product's id to its price
 * now (tax included) and name. Returns the WooCommerce changes and the totals.
 */
export function planEdit(order, lines, prices, { freeAbove, deliveryFee }) {
  const wanted = new Map(lines.filter((l) => l.lineId != null).map((l) => [String(l.lineId), l]));
  const lineItems = [];
  const changes = [];
  let items = 0;

  for (const li of order.lineItems) {
    const want = wanted.get(String(li.id));
    const unit = li.qty ? (li.total + li.totalTax) / li.qty : 0;
    if (!want) {
      // A quantity of 0 is how WooCommerce is told to remove a line.
      lineItems.push({ id: li.id, quantity: 0 });
      changes.push(`removed ${li.name} x${li.qty}`);
      continue;
    }
    items += unit * want.qty;
    if (want.qty !== li.qty) {
      // WooCommerce does not reprice a line when only its quantity changes, so
      // the totals go with it, at the price the customer was charged.
      // Worked out from the price with tax, which is a round figure, so three
      // of a Rs 200 item come to Rs 600 and not Rs 600.01.
      const rate = li.total ? Math.round((li.totalTax / li.total) * 100) / 100 : 0;
      const total = round((unit * want.qty) / (1 + rate));
      const subtotal = li.subtotal > li.total && li.total ? round(total * (li.subtotal / li.total)) : total;
      lineItems.push({ id: li.id, quantity: want.qty, subtotal: subtotal.toFixed(2), total: total.toFixed(2) });
      changes.push(`${li.name} ${li.qty} → ${want.qty}`);
    }
  }
  for (const l of lines.filter((x) => x.lineId == null)) {
    const p = prices.get(String(l.productId));
    if (!p) throw fail(400, `Product ${l.productId} can't be added.`);
    items += p.price * l.qty;
    lineItems.push({ product_id: l.productId, quantity: l.qty });
    changes.push(`added ${p.name} x${l.qty}`);
  }
  if (!changes.length) throw fail(400, "Nothing was changed.");

  const discount = order.feeLines.filter((f) => f.total < 0).reduce((s, f) => s + Math.abs(f.total + f.totalTax), 0);
  const otherFees = order.feeLines.filter((f) => f.total > 0).reduce((s, f) => s + f.total + f.totalTax, 0);
  const delivery = items - discount >= freeAbove ? 0 : deliveryFee;
  const oldDelivery = round(order.shippingTotal);

  const shippingLines = [];
  const current = (order.shippingLines || [])[0];
  if (round(delivery) !== oldDelivery) {
    if (current) shippingLines.push(delivery > 0 ? { id: current.id, total: String(delivery) } : { id: current.id, method_id: null });
    else if (delivery > 0) shippingLines.push({ method_id: "flat_rate", method_title: "Delivery Charges", total: String(delivery) });
    changes.push(delivery > 0 ? `delivery charge Rs ${delivery}` : "free delivery");
  }

  const total = round(items - discount + delivery + otherFees);
  return {
    payload: { line_items: lineItems, ...(shippingLines.length ? { shipping_lines: shippingLines } : {}) },
    changes,
    estimate: { items: round(items), discount: round(discount), delivery, fees: round(otherFees), total, oldTotal: order.total, difference: round(total - order.total) },
  };
}

export function createOrderEdits({ wc, razorpay, payLinks, priceProducts, rules, siteUrl = "https://sbayurveda.com" }) {
  async function prepare(order, lines) {
    const no = reasonNotEditable(order);
    if (no) throw fail(409, no);
    const clean = cleanLines(order, lines);
    const added = clean.filter((l) => l.lineId == null);
    const prices = new Map();
    if (added.length) {
      let priced;
      try {
        priced = await priceProducts(added.map((l) => ({ id: l.productId, qty: l.qty })));
      } catch (err) {
        throw fail(400, err.message);
      }
      for (const p of priced.items) prices.set(String(p.wcId), { price: p.price, name: p.name });
    }
    return planEdit(order, clean, prices, rules);
  }

  async function preview(orderId, lines) {
    const order = await wc.load(orderId);
    const { estimate, changes } = await prepare(order, lines);
    return { ...estimate, changes, paid: order.isPaid };
  }

  // A link for the extra a paid order now costs. Razorpay texts it to the buyer.
  async function topUpLink(order, amount) {
    const phone = String(order.billing?.phone || "").replace(/\D/g, "").slice(-10);
    const canText = /^[6-9]\d{9}$/.test(phone);
    const now = Date.now();
    const link = await razorpay.paymentLink.create({
      amount: Math.round(amount * 100),
      currency: "INR",
      accept_partial: false,
      expire_by: Math.floor((now + 3 * 24 * 60 * 60 * 1000) / 1000),
      reference_id: `${order.number}-x${now.toString(36)}`,
      description: `Extra for SB Ayurveda order ${order.number}`,
      customer: {
        name: `${order.billing?.first_name || ""} ${order.billing?.last_name || ""}`.trim() || "Customer",
        ...(canText ? { contact: `+91${phone}` } : {}),
      },
      notify: { sms: canText, email: false },
      reminder_enable: false,
      // Not "order_id": that is what marks a COD link, and this is not one.
      notes: { topup_order_id: String(order.id), order_number: String(order.number) },
      callback_url: `${siteUrl}/track-order?order=${order.number}`,
      callback_method: "get",
    });
    return { id: link.id, url: link.short_url, amount, state: "open", at: now, texted: canText };
  }

  /**
   * Saves the change. With an open COD link closed first, under that link's
   * lock, so no payment of the old amount can land half way.
   */
  function apply(orderId, lines) {
    return payLinks.beforeBooking(orderId, async () => {
      const order = await wc.load(orderId);
      const { payload, changes } = await prepare(order, lines);
      let saved = await wc.save(order.id, { items: payload });
      const difference = round(saved.total - order.total);
      const result = { order: saved, changes, oldTotal: order.total, newTotal: saved.total, difference };
      const lines_ = [`Items changed from the admin page: ${changes.join("; ")}.`, `Total Rs ${order.total} → Rs ${saved.total}.`];

      if (order.isPaid && difference < 0) {
        result.refundDue = -difference;
        result.paymentId = order.transactionId || order.razorpayPaymentId || "";
        lines_.push(`REFUND DUE: Rs ${-difference} to the customer in Razorpay${result.paymentId ? ` (payment ${result.paymentId})` : ""}.`);
      } else if (order.isPaid && difference > 0) {
        if (order.topUp?.state === "open" && order.topUp.id) {
          await razorpay.paymentLink.cancel(order.topUp.id).catch(() => {});
        }
        try {
          const topUp = await topUpLink(saved, difference);
          saved = await wc.save(order.id, { topUp });
          result.order = saved;
          result.topUp = topUp;
          lines_.push(`Customer to pay Rs ${difference} extra by link ${topUp.url}${topUp.texted ? " (sent by SMS)" : ""}.`);
        } catch (err) {
          result.topUpError = `The order is saved, but Razorpay did not make the link for Rs ${difference}: ${err.error?.description || err.message}`;
          lines_.push(`Customer owes Rs ${difference} extra. No link was made: ${err.error?.description || err.message}`);
        }
      } else if (!order.isPaid) {
        lines_.push(`Cash to collect on delivery is now Rs ${saved.total}.`);
      }
      await wc.note(order.id, lines_.join(" ")).catch(() => {});
      return result;
    });
  }

  /** A paid link for the difference. null if the link isn't one of these. */
  async function topUpPaid(linkId) {
    const link = await razorpay.paymentLink.fetch(linkId);
    const orderId = Number(link?.notes?.topup_order_id);
    if (!orderId) return null;
    if (link.status !== "paid") return { paid: false };
    const order = await wc.load(orderId);
    if (order.topUp?.id !== link.id) {
      await wc.note(orderId, `CHECK PAYMENT: an old extra-payment link ${link.id} was paid (Rs ${Number(link.amount_paid) / 100}). Refund it in Razorpay if it is not owed.`).catch(() => {});
      return { paid: true, stale: true };
    }
    if (order.topUp.state === "paid") return { paid: true, order };
    const payment = (link.payments || []).find((p) => p.status === "captured") || link.payments?.[0];
    const saved = await wc.save(orderId, { topUp: { ...order.topUp, state: "paid", paidAt: Date.now(), paymentId: payment?.payment_id || "" } });
    await wc.note(orderId, `Extra Rs ${Number(link.amount_paid) / 100} paid online (${payment?.payment_id || link.id}).`).catch(() => {});
    return { paid: true, order: saved };
  }

  return { preview, apply, topUpPaid };
}
