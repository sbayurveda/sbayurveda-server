// Order search over the bridge's local copy of every order.
//
// The orders page loads only the most recent 100 by default and its search box
// filtered that loaded set, so an older order number came back as "no orders"
// even though the order existed. A search now runs here, over every order since
// the shop opened, and the page shows whatever matches.

function haystack(o) {
  const b = o.billing || {};
  return [
    o.number, o.id, b.first_name, b.last_name, b.email, b.phone, o.shipping?.phone,
    o.transactionId, o.trackingCode,
    ...(o.lineItems || []).map((li) => li.name),
  ].join(" ").toLowerCase();
}

export function searchOrders(orders, { search = "", status, after, before, page = 1, perPage = 50 } = {}) {
  const raw = String(search).trim().toLowerCase();
  const term = raw.replace(/^#/, "");
  let rows = orders;
  if (status && status !== "any") rows = rows.filter((o) => o.status === status);
  if (after) rows = rows.filter((o) => String(o.dateCreated || "") >= after);
  if (before) rows = rows.filter((o) => String(o.dateCreated || "") <= before);
  if (term) {
    // An exact order number goes first, so typing "15739" doesn't bury that
    // order under phone numbers that happen to contain the same digits.
    const exact = rows.filter((o) => String(o.number) === term || String(o.id) === term);
    const exactIds = new Set(exact.map((o) => o.id));
    const rest = rows.filter((o) => !exactIds.has(o.id) && haystack(o).includes(term));
    rows = [...exact, ...rest];
  }
  const size = Math.min(100, Math.max(1, Number(perPage) || 50));
  const p = Math.max(1, Number(page) || 1);
  return {
    orders: rows.slice((p - 1) * size, p * size),
    total: rows.length,
    totalPages: Math.max(1, Math.ceil(rows.length / size)),
  };
}
