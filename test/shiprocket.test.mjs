// Booking a courier spends real money, so most of these pin the ways a parcel
// could be bought twice, sent to the wrong place, or collect the wrong cash.
// Shiprocket is a local stand-in; nothing here touches the real service.

import { test, before, after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const PORT = 4733;
process.env.SHIPROCKET_BASE_URL = `http://127.0.0.1:${PORT}`;
process.env.SHIPROCKET_EMAIL = "api@example.com";
process.env.SHIPROCKET_PASSWORD = "test";

const sr = await import("../shiprocket.js");

const PARCEL = { weight: 0.5, length: 20, breadth: 15, height: 10 };
let server, calls, replies, shown;

before(() => new Promise((ok) => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const path = req.url.split("?")[0];
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ path, body, url: req.url, auth: req.headers.authorization });
      const key = Object.keys(replies).find((k) => path.startsWith(k));
      const [status, data] = key ? replies[key](body, calls.filter((c) => c.path === path).length) : [404, { message: "404" }];
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(status === 204 ? "" : JSON.stringify(data));
    });
  }).listen(PORT, ok);
}));
after(() => server.close());

beforeEach(() => {
  sr._reset();
  calls = [];
  shown = { data: { status: "NEW", shipments: { awb: null, status: "PENDING" }, awb_data: { awb: "" } } };
  replies = {
    "/auth/login": () => [200, { token: "t1" }],
    "/orders/create/adhoc": () => [200, { order_id: 900, shipment_id: 800, status: "NEW" }],
    "/orders/show": () => [200, shown],
    "/orders/cancel": () => [204],
    "/courier/assign/awb": () => [200, { awb_assign_status: 1, response: { data: { awb_code: "AWB1", courier_name: "Delhivery Surface" } } }],
    "/courier/generate/pickup": () => [200, { pickup_status: 1, response: { pickup_scheduled_date: "2026-12-16 12:00:00" } }],
    "/courier/generate/label": () => [200, { label_created: 1, label_url: "https://x.test/l.pdf" }],
    "/settings/company/pickup": () => [200, { data: { shipping_address: [{ pickup_location: "Primary", pin_code: "136156" }] } }],
    "/courier/serviceability": () => [200, { data: { recommended_courier_company_id: 2, available_courier_companies: [
      { courier_company_id: 1, courier_name: "Dear", rate: 90, estimated_delivery_days: "2" },
      { courier_company_id: 2, courier_name: "Cheap", rate: 54, estimated_delivery_days: "4" },
      { courier_company_id: 3, courier_name: "Blocked", rate: 10, blocked: 1 },
    ] } }],
  };
});

const makeOrder = (over = {}) => ({
  id: 16250, number: "16250", status: "processing", dateCreated: "2026-12-14T08:05:00", total: 590,
  paymentMethod: "cod", isPaid: false, trackingCode: "",
  billing: { first_name: "Asha", last_name: "Rao", address_1: "12 MG Road", city: "Pune", state: "MH", postcode: "411001", phone: "+91 98765 43210", email: "a@example.com" },
  shipping: {},
  lineItems: [{ id: 1, productId: 7, name: "Chyawanprash", sku: "", qty: 2, total: 476.19, totalTax: 23.81 }],
  shiprocket: { orderId: "", shipmentId: "", reference: "", status: "" },
  ...over,
});

// WooCommerce, in memory, applying changes the way updateWooOrder does.
function store(order, { failSaves = [] } = {}) {
  const w = {
    order, saves: [], notes: [],
    load: async () => structuredClone(w.order),
    save: async (_id, c) => {
      w.saves.push(c);
      if (failSaves.includes(w.saves.length)) throw new Error("WooCommerce down");
      const t = c.tracking || {};
      w.order = {
        ...w.order,
        ...(c.status ? { status: c.status } : {}),
        ...(t.trackingCode !== undefined ? { trackingCode: t.trackingCode } : {}),
        ...(t.pickedUp !== undefined ? { pickedUp: t.pickedUp } : {}),
        shiprocket: { ...w.order.shiprocket, ...c.shiprocket },
      };
      return structuredClone(w.order);
    },
    note: async (_id, n) => w.notes.push(n),
  };
  return w;
}
const count = (path) => calls.filter((c) => c.path === path).length;
const book = (w, courier = 2) => sr.bookShipment(16250, PARCEL, courier, { wc: w });

describe("what Shiprocket is told", () => {
  test("the courier collects exactly the order total", () => {
    const p = sr.buildOrderPayload(makeOrder(), PARCEL);
    assert.equal(p.payment_method, "COD");
    assert.equal(p.sub_total, 590);
    for (const f of ["shipping_charges", "transaction_charges", "giftwrap_charges", "total_discount"]) {
      assert.equal(p[f], undefined, `${f} would change the amount collected`);
    }
  });

  test("a paid order collects nothing, whatever its payment method", () => {
    assert.equal(sr.buildOrderPayload(makeOrder({ isPaid: true }), PARCEL).payment_method, "Prepaid");
  });

  test("an unpaid online order is refused", () => {
    assert.throws(() => sr.buildOrderPayload(makeOrder({ paymentMethod: "razorpay" }), PARCEL), /not been paid/);
  });

  test("state codes, phone and item price are put in Shiprocket's form", () => {
    const p = sr.buildOrderPayload(makeOrder(), PARCEL);
    assert.equal(p.billing_state, "Maharashtra");
    assert.equal(p.billing_phone, 9876543210);
    assert.equal(p.order_items[0].selling_price, 250);
    assert.equal(p.order_date, "2026-12-14 08:05");
  });

  test("the shipping address wins when there is one", () => {
    const p = sr.buildOrderPayload(makeOrder({ shipping: { first_name: "Ravi", address_1: "5 Park St", city: "Kolkata", state: "WB", postcode: "700016" } }), PARCEL);
    assert.equal(p.billing_customer_name, "Ravi");
    assert.equal(p.billing_pincode, 700016);
    assert.equal(p.billing_phone, 9876543210);
  });

  test("a bad address or weight is named, not sent", () => {
    const o = makeOrder();
    o.billing.postcode = "4110";
    assert.throws(() => sr.buildOrderPayload(o, PARCEL), /pin code/);
    assert.throws(() => sr.parseParcel({ ...PARCEL, weight: 0 }), /Weight/);
    assert.throws(() => sr.parseParcel({ ...PARCEL, height: "" }), /Height/);
  });
});

test("prices come cheapest first, without blocked couriers", async () => {
  const rates = await sr.courierRates(makeOrder(), PARCEL);
  assert.deepEqual(rates.map((r) => [r.id, r.price, r.recommended]), [[2, 54, true], [1, 90, false]]);
  const url = calls.at(-1).url;
  assert.match(url, /cod=1/);
  assert.match(url, /pickup_postcode=136156/);
  assert.match(url, /delivery_postcode=411001/);
});

describe("booking", () => {
  test("saves the tracking number and pickup date, and leaves the status alone", async () => {
    const w = store(makeOrder());
    const r = await book(w);
    assert.equal(r.awb, "AWB1");
    assert.equal(r.warning, "");
    assert.equal(w.order.trackingCode, "AWB1");
    assert.equal(w.order.status, "processing", "booked is not shipped");
    assert.equal(calls.find((c) => c.path === "/courier/assign/awb").body.courier_id, 2);
  });

  test("the ids are on the order before any money is spent", async () => {
    const w = store(makeOrder(), { failSaves: [1] });
    await assert.rejects(book(w));
    assert.equal(count("/courier/assign/awb"), 0);
  });

  test("two clicks book one parcel", async () => {
    const w = store(makeOrder());
    const r = await Promise.allSettled([book(w), book(w)]);
    assert.deepEqual(r.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(count("/courier/assign/awb"), 1);
  });

  test("a booking WooCommerce failed to save is found again, not bought again", async () => {
    const w = store(makeOrder(), { failSaves: [2] });
    await assert.rejects(book(w), /IS booked.*AWB1/);
    shown.data.awb_data.awb = "AWB1";
    shown.data.status = "READY TO SHIP";
    const r = await book(w);
    assert.equal(r.awb, "AWB1");
    assert.equal(count("/courier/assign/awb"), 1);
    assert.equal(count("/orders/create/adhoc"), 1);
  });

  test("after a failed courier, the retry replaces the unpaid order under a new id", async () => {
    const w = store(makeOrder());
    replies["/courier/assign/awb"] = (_b, n) => n === 1
      ? [200, { awb_assign_status: 0, response: { data: { awb_assign_error: "Insufficient balance" } } }]
      : [200, { awb_assign_status: 1, response: { data: { awb_code: "AWB2", courier_name: "X" } } }];
    await assert.rejects(book(w), /Insufficient balance/);
    assert.equal(w.order.trackingCode, "");
    await book(w);
    assert.deepEqual(calls.filter((c) => c.path === "/orders/create/adhoc").map((c) => c.body.order_id), ["16250", "16250-2"]);
    assert.equal(count("/orders/cancel"), 1);
  });

  test("a cancelled booking's old tracking number is not picked up again", async () => {
    const w = store(makeOrder({ shiprocket: { orderId: "900", shipmentId: "800", reference: "16250", status: "" } }));
    shown.data.status = "CANCELED";
    shown.data.awb_data.awb = "OLD";
    assert.equal((await book(w)).awb, "AWB1");
  });

  test("if Shiprocket can't say what it holds, nothing is booked", async () => {
    const w = store(makeOrder({ shiprocket: { orderId: "900", shipmentId: "800", reference: "16250", status: "" } }));
    replies["/orders/show"] = () => [500, { message: "down" }];
    await assert.rejects(book(w));
    assert.equal(count("/courier/assign/awb"), 0);
  });

  test("an order already tracked, or cancelled, is refused", async () => {
    await assert.rejects(book(store(makeOrder({ trackingCode: "X" }))), /already has tracking/);
    await assert.rejects(book(store(makeOrder({ status: "cancelled" }))), /can't be booked/);
    assert.equal(calls.length, 0);
  });

  test("a failed pickup request is a warning; the booking stands", async () => {
    replies["/courier/generate/pickup"] = () => [400, { message: "No slots" }];
    const w = store(makeOrder());
    const r = await book(w);
    assert.match(r.warning, /No slots/);
    assert.equal(w.order.trackingCode, "AWB1");
  });

  test("an expired token is renewed once", async () => {
    replies["/courier/serviceability"] = (_b, n) => n === 1 ? [401, {}] : [200, { data: { available_courier_companies: [] } }];
    await sr.courierRates(makeOrder(), PARCEL);
    assert.equal(count("/auth/login"), 2);
  });

  test("the pickup name is sent exactly as Shiprocket saved it", async () => {
    replies["/settings/company/pickup"] = () => [200, { data: { shipping_address: [{ pickup_location: "primary ", pin_code: "136156" }] } }];
    await book(store(makeOrder()));
    const created = calls.find((c) => c.path === "/orders/create/adhoc");
    assert.equal(created.body.pickup_location, "primary ");
  });

  test("with one saved address under another name, that address is used", async () => {
    replies["/settings/company/pickup"] = () => [200, { data: { shipping_address: [{ pickup_location: "Home", pin_code: "136156" }] } }];
    await book(store(makeOrder()));
    assert.equal(calls.find((c) => c.path === "/orders/create/adhoc").body.pickup_location, "Home");
  });

  test("with several addresses and none matching, nothing is booked and the names are listed", async () => {
    replies["/settings/company/pickup"] = () => [200, { data: { shipping_address: [{ pickup_location: "Home", pin_code: "1" }, { pickup_location: "Shop", pin_code: "2" }] } }];
    await assert.rejects(book(store(makeOrder())), /"Home", "Shop"/);
    assert.equal(count("/orders/create/adhoc"), 0);
  });

  test("references count up", () => {
    assert.equal(sr.nextReference("16250", ""), "16250");
    assert.equal(sr.nextReference("16250", "16250"), "16250-2");
    assert.equal(sr.nextReference("16250", "16250-2"), "16250-3");
  });
});

describe("courier updates", () => {
  const booked = (over = {}) => makeOrder({ trackingCode: "AWB1", shiprocket: { orderId: "900", shipmentId: "800", reference: "16250", status: "Booked" }, ...over });
  const send = async (w, e) => sr.applyUpdate({ awb: "AWB1", sr_order_id: 900, is_return: 0, ...e }, { orders: [w.order], wc: w });

  test("picked up marks it shipped, delivered marks it delivered, never paid", async () => {
    const w = store(booked());
    await send(w, { current_status: "PICKED UP" });
    assert.equal(w.order.status, "shipped");
    assert.equal(w.order.pickedUp, true);
    await send(w, { current_status: "Delivered" });
    assert.equal(w.order.status, "delivered");
    assert.ok(w.saves.every((s) => s.markPaid === undefined));
  });

  test("a late update can't reopen a delivered order", async () => {
    const w = store(booked());
    await send(w, { current_status: "DELIVERED" });
    await send(w, { current_status: "IN TRANSIT" });
    assert.equal(w.order.status, "delivered");
    assert.equal(w.saves.length, 1);
  });

  test("an order cancelled or refunded by staff keeps that status", async () => {
    const w = store(booked({ status: "refunded" }));
    await send(w, { current_status: "IN TRANSIT" });
    assert.equal(w.order.status, "refunded");
  });

  test("the same update twice is written once", async () => {
    const w = store(booked());
    await send(w, { current_status: "IN TRANSIT" });
    await send(w, { current_status: "IN TRANSIT" });
    assert.equal(w.saves.length, 1);
  });

  test("a parcel coming back is flagged and not called delivered", async () => {
    const w = store(booked({ status: "shipped" }));
    await send(w, { current_status: "RTO DELIVERED" });
    assert.equal(w.order.status, "shipped");
    assert.match(w.notes[0], /RTO DELIVERED/);
  });

  test("a customer return and an unknown parcel change nothing", async () => {
    const w = store(booked());
    await send(w, { current_status: "DELIVERED", is_return: 1 });
    await send(w, { awb: "OTHER", sr_order_id: 1, current_status: "DELIVERED" });
    assert.equal(w.saves.length, 0);
  });

  test("a cancelled booking frees the order to be booked again", async () => {
    const w = store(booked());
    await send(w, { current_status: "CANCELED" });
    assert.equal(w.order.trackingCode, "");
    await book(w);
    assert.equal(calls.find((c) => c.path === "/orders/create/adhoc").body.order_id, "16250-2");
  });

  test("tracking survives when WooCommerce doesn't know the status", async () => {
    const w = store(booked());
    const save = w.save;
    w.save = async (id, c) => {
      if (c.status) throw Object.assign(new Error("unknown status"), { status: 400 });
      return save(id, c);
    };
    await send(w, { current_status: "IN TRANSIT" });
    assert.equal(w.order.pickedUp, true);
  });
});
