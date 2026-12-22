// Changing an order's items from the admin page, against pretend WooCommerce
// and Razorpay.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { reasonNotEditable, cleanLines, planEdit, createOrderEdits } from "../orderEdit.js";

const RULES = { freeAbove: 799, deliveryFee: 54 };
// Prices on this store include 5% GST; WooCommerce keeps them before tax.
const line = (id, productId, qty, unitWithTax, name = `P${productId}`) => {
  const total = Math.round((unitWithTax / 1.05) * qty * 100) / 100;
  return { id, productId, name, qty, price: total / qty, subtotal: total, total, totalTax: Math.round((unitWithTax * qty - total) * 100) / 100 };
};
const order = (extra = {}) => ({
  id: 501, number: "17501", status: "processing", isPaid: false, trackingCode: "", total: 0,
  billing: { first_name: "Asha", last_name: "Test", phone: "9800000001" },
  lineItems: [line(11, 6632, 2, 400), line(12, 7124, 1, 200)],
  feeLines: [{ id: 91, name: "Cash on Delivery Fee", total: 36, totalTax: 0 }],
  shippingLines: [], shippingTotal: 0, ...extra,
});
const withTotal = (o) => ({ ...o, total: Math.round(o.lineItems.reduce((s, l) => s + l.total + l.totalTax, 0) + o.feeLines.reduce((s, f) => s + f.total + f.totalTax, 0) + o.shippingTotal) });

describe("what can be changed", () => {
  test("only before a courier is booked, and only open orders", () => {
    assert.equal(reasonNotEditable(order()), "");
    assert.match(reasonNotEditable(order({ trackingCode: "AWB1" })), /courier is already booked/);
    assert.match(reasonNotEditable(order({ status: "shipped" })), /"shipped"/);
    assert.match(reasonNotEditable(order({ status: "cancelled" })), /"cancelled"/);
  });

  test("bad lists are refused; adding a product already there raises its quantity", () => {
    const o = order();
    assert.throws(() => cleanLines(o, []), /at least one item/);
    assert.throws(() => cleanLines(o, [{ lineId: 99, qty: 1 }]), /no longer on this order/);
    assert.throws(() => cleanLines(o, [{ lineId: 11, qty: 0 }]), /1 to 99/);
    assert.throws(() => cleanLines(o, [{ lineId: 11, qty: 1.5 }]), /1 to 99/);
    assert.deepEqual(cleanLines(o, [{ lineId: 11, qty: 2 }, { productId: 6632, qty: 1 }]).map((l) => [l.productId, l.qty]), [[6632, 3]]);
    assert.deepEqual(cleanLines(o, [{ productId: 9, qty: 1 }, { productId: 9, qty: 2 }]).map((l) => [l.productId, l.qty]), [[9, 3]]);
  });
});

describe("the plan", () => {
  test("kept items keep their price, new ones take today's, delivery follows the rule", () => {
    const o = withTotal(order());
    const plan = planEdit(o, cleanLines(o, [{ lineId: 11, qty: 1 }, { productId: 8000, qty: 1 }]), new Map([["8000", { price: 150, name: "New" }]]), RULES);
    // 400 kept + 150 new = 550 < 799, so delivery is charged; COD fee stays.
    assert.deepEqual(plan.estimate, { items: 550, discount: 0, delivery: 54, fees: 36, total: 640, oldTotal: 1036, difference: -396 });
    assert.deepEqual(plan.payload.line_items, [
      { id: 11, quantity: 1, subtotal: "380.95", total: "380.95" },
      { id: 12, quantity: 0 },
      { product_id: 8000, quantity: 1 },
    ]);
    assert.deepEqual(plan.payload.shipping_lines, [{ method_id: "flat_rate", method_title: "Delivery Charges", total: "54" }]);
    assert.deepEqual(plan.changes, ["P6632 2 → 1", "removed P7124 x1", "added New x1", "delivery charge Rs 54"]);
  });

  test("crossing the free-delivery line removes the charge; a discount stays", () => {
    const o = withTotal(order({ lineItems: [line(11, 6632, 1, 700)], shippingLines: [{ id: 77, total: 54, totalTax: 0 }], shippingTotal: 54,
      feeLines: [{ id: 92, name: "Discount (SB10)", total: -47.62, totalTax: -2.38 }] }));
    const plan = planEdit(o, cleanLines(o, [{ lineId: 11, qty: 2 }]), new Map(), RULES);
    assert.deepEqual(plan.payload.shipping_lines, [{ id: 77, method_id: null }]);
    assert.equal(plan.estimate.total, 1350);
  });

  test("no change is refused", () => {
    const o = withTotal(order());
    assert.throws(() => planEdit(o, cleanLines(o, [{ lineId: 11, qty: 2 }, { lineId: 12, qty: 1 }]), new Map(), RULES), /Nothing was changed/);
  });
});

function fakes(start) {
  let current = withTotal(start);
  const saves = [];
  const notes = [];
  const links = [];
  const cancelled = [];
  const wc = {
    load: async () => structuredClone(current),
    save: async (id, changes) => {
      saves.push(changes);
      if (changes.items) {
        // Pretend WooCommerce: apply the lines and work out the total again.
        const items = [];
        for (const li of current.lineItems) {
          const c = changes.items.line_items.find((x) => x.id === li.id);
          if (!c) items.push(li);
          else if (c.quantity > 0) items.push({ ...li, qty: c.quantity, total: Number(c.total), subtotal: Number(c.subtotal), totalTax: Math.round(Number(c.total) * 5) / 100 });
        }
        for (const c of changes.items.line_items.filter((x) => x.product_id)) items.push(line(900 + items.length, c.product_id, c.quantity, 150));
        const ship = changes.items.shipping_lines?.[0];
        const shippingTotal = ship ? (ship.method_id === null ? 0 : Number(ship.total)) : current.shippingTotal;
        current = withTotal({ ...current, lineItems: items, shippingTotal });
      }
      if (changes.topUp) current = { ...current, topUp: changes.topUp };
      return structuredClone(current);
    },
    note: async (id, text) => notes.push(text),
  };
  const razorpay = { paymentLink: {
    create: async (body) => { links.push(body); return { id: `plink_${links.length}`, short_url: `https://rzp.io/x/${links.length}` }; },
    cancel: async (id) => cancelled.push(id),
    fetch: async (id) => ({ id, status: "paid", amount_paid: 10000, notes: links[Number(id.split("_")[1]) - 1]?.notes || {}, payments: [{ payment_id: "pay_X", status: "captured" }] }),
  } };
  const closedFirst = [];
  const payLinks = { beforeBooking: async (id, fn) => { closedFirst.push(id); return fn(); } };
  const priceProducts = async (items) => ({ items: items.map((i) => ({ wcId: i.id, price: 150, name: `New ${i.id}`, qty: i.qty })) });
  const edits = createOrderEdits({ wc, razorpay, payLinks, priceProducts, rules: RULES });
  return { edits, saves, notes, links, cancelled, closedFirst, get current() { return current; } };
}

describe("saving", () => {
  test("a COD order: the open link is closed first and the note gives the new cash amount", async () => {
    const f = fakes(order());
    const r = await f.edits.apply(501, [{ lineId: 11, qty: 2 }, { lineId: 12, qty: 1 }, { productId: 8000, qty: 1 }]);
    assert.deepEqual(f.closedFirst, [501]);
    assert.equal(r.difference, 150);
    assert.equal(r.topUp, undefined);
    assert.match(f.notes[0], /added New 8000 x1/);
    assert.match(f.notes[0], /Cash to collect on delivery is now Rs 1186/);
    assert.equal(f.links.length, 0);
  });

  test("a paid order that now costs less says how much to refund", async () => {
    const f = fakes(order({ isPaid: true, transactionId: "pay_ABC", feeLines: [] }));
    const r = await f.edits.apply(501, [{ lineId: 11, qty: 2 }]);
    assert.equal(r.refundDue, 200);
    assert.equal(r.paymentId, "pay_ABC");
    assert.match(f.notes[0], /REFUND DUE: Rs 200 .*pay_ABC/);
  });

  test("a paid order that now costs more gets a link that the COD code will not take for its own", async () => {
    const f = fakes(order({ isPaid: true, feeLines: [] }));
    const r = await f.edits.apply(501, [{ lineId: 11, qty: 2 }, { lineId: 12, qty: 2 }]);
    assert.equal(r.difference, 200);
    assert.equal(r.topUp.url, "https://rzp.io/x/1");
    assert.equal(f.links[0].amount, 20000);
    assert.equal(f.links[0].notes.order_id, undefined);
    assert.equal(f.links[0].notes.topup_order_id, "501");
    assert.equal(f.links[0].notify.sms, true);
    assert.equal(f.current.topUp.state, "open");

    const paid = await f.edits.topUpPaid("plink_1");
    assert.equal(paid.order.topUp.state, "paid");
    assert.match(f.notes.at(-1), /Extra Rs 100 paid online \(pay_X\)/);
  });

  test("a booked order can't be changed, and nothing is saved", async () => {
    const f = fakes(order({ trackingCode: "AWB9" }));
    await assert.rejects(f.edits.apply(501, [{ lineId: 11, qty: 1 }]), (e) => e.status === 409);
    assert.equal(f.saves.length, 0);
  });

  test("a COD link is not mistaken for an extra-payment link", async () => {
    const f = fakes(order());
    f.links.push({ notes: { order_id: "501" } });
    assert.equal(await f.edits.topUpPaid("plink_1"), null);
  });
});

test("raising a quantity keeps a round price with tax", () => {
  const o = withTotal(order({ lineItems: [line(12, 7124, 1, 200)], feeLines: [] }));
  const plan = planEdit(o, cleanLines(o, [{ lineId: 12, qty: 3 }]), new Map(), RULES);
  assert.deepEqual(plan.payload.line_items, [{ id: 12, quantity: 3, subtotal: "571.43", total: "571.43" }]);
});
