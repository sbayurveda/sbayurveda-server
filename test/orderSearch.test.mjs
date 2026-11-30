import { test } from "node:test";
import assert from "node:assert/strict";
import { searchOrders } from "../orderSearch.js";

const o = (id, extra = {}) => ({
  id, number: String(id), status: "processing", dateCreated: "2026-10-01T10:00:00",
  billing: { first_name: "A", last_name: "B", phone: "9000000000", email: "a@b.in" },
  lineItems: [{ name: "Chyawanprash" }], ...extra,
});

const orders = Array.from({ length: 300 }, (_, i) => o(20000 - i));

test("finds an old order beyond the most recent hundred", () => {
  const r = searchOrders(orders, { search: "19750" });
  assert.equal(r.orders[0].id, 19750);
});

test("accepts a leading #", () => {
  assert.equal(searchOrders(orders, { search: "#19800" }).orders[0].id, 19800);
});

test("puts the exact order number before partial matches", () => {
  const list = [o(1, { billing: { phone: "9157390000" } }), o(15739)];
  const r = searchOrders(list, { search: "15739" });
  assert.equal(r.orders[0].id, 15739);
  assert.equal(r.total, 2);
});

test("matches customer name and product", () => {
  const list = [o(1, { billing: { first_name: "Ravi" } }), o(2)];
  assert.equal(searchOrders(list, { search: "ravi" }).total, 1);
  assert.equal(searchOrders(list, { search: "chyawan" }).total, 2);
});

test("applies status and date filters and paginates", () => {
  const list = [o(1, { status: "cancelled" }), o(2, { dateCreated: "2026-01-01T00:00:00" }), o(3)];
  assert.equal(searchOrders(list, { status: "cancelled" }).total, 1);
  assert.equal(searchOrders(list, { after: "2026-09-01T00:00:00" }).total, 2);
  const paged = searchOrders(orders, { search: "chyawan", perPage: 100, page: 3 });
  assert.equal(paged.totalPages, 3);
  assert.equal(paged.orders.length, 100);
});
