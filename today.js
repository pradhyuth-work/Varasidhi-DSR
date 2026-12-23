// "To do now" on the admin dashboard: what is running out, which routes are
// open, who has not paid lately, and discounts waiting for approval. Read only.
import { database } from "./database.js";
import { ensureCommissions } from "./commissions.js";

// Defaults, not business rules: change them here.
export const LOW_COVER_DAYS = 5; // warn when stock lasts this many days or fewer
export const SPEED_DAYS = 14; // how far back selling speed is measured
export const UNPAID_DAYS = 7; // a buyer who owes money and has not paid for this long

// Taken off what a buyer owes, but no money came in. A commission entered as a
// payment is money received (owner's rule, 23 Dec 2026), so it is not listed here.
const NOT_MONEY = ["DISCOUNT", "EMPTY_PACKETS"].map((m) => `'${m}'`).join(", ");

export async function buildToday() {
  await ensureCommissions();
  const [stock, routes, unpaid, discounts] = await Promise.all([
    // Speed is what left the warehouse less what came back, over the days there
    // is history for. A product that has not moved lately is not a warning.
    database.all(
      `WITH span AS (
         SELECT GREATEST(1, LEAST(${SPEED_DAYS}, EXTRACT(EPOCH FROM now() - MIN(created_at)) / 86400)) AS days FROM dispatches
       ), out_qty AS (
         SELECT product_id, SUM(qty) AS qty FROM dispatches
          WHERE created_at >= now() - interval '${SPEED_DAYS} days' GROUP BY product_id
       ), back_qty AS (
         SELECT product_id, SUM(qty_returned) AS qty FROM stock_returns
          WHERE created_at >= now() - interval '${SPEED_DAYS} days' GROUP BY product_id
       )
       SELECT p.id, p.name, p.warehouse_stock AS stock,
              ((o.qty - COALESCE(b.qty, 0)) / span.days)::float8 AS per_day
         FROM products p JOIN out_qty o ON o.product_id = p.id
         LEFT JOIN back_qty b ON b.product_id = p.id CROSS JOIN span
        WHERE o.qty > COALESCE(b.qty, 0)`,
    ),
    // Opening a buyer's page creates an empty route, so only routes with stock
    // or money on them count, dated from the first of either.
    database.all(
      `SELECT s.buyer_id, pr.name,
              FLOOR(EXTRACT(EPOCH FROM now() - LEAST(d.first_at, y.first_at)) / 86400)::int AS days,
              COALESCE(i.units, 0)::int AS units
         FROM dsr_sessions s JOIN profiles pr ON pr.id = s.buyer_id
         LEFT JOIN LATERAL (SELECT MIN(created_at) AS first_at FROM dispatches WHERE dsr_id = s.id) d ON true
         LEFT JOIN LATERAL (SELECT SUM(opening_stock + loaded_stock) AS units FROM dsr_items WHERE dsr_id = s.id) i ON true
         LEFT JOIN LATERAL (SELECT MIN(paid_at) AS first_at FROM payments WHERE dsr_id = s.id) y ON true
        WHERE s.status = 'IN_PROGRESS' AND COALESCE(d.first_at, y.first_at) IS NOT NULL
        ORDER BY days DESC, pr.name`,
    ),
    // Same balance as the dashboard: an open route's sales and payments count.
    // The days run from the last money in, or from when the debt began if that is
    // later, so a buyer who cleared up and then took stock today is not late.
    database.all(
      `SELECT buyer_id, name, balance, FLOOR(EXTRACT(EPOCH FROM now() - GREATEST(paid_at, owes_since)) / 86400)::int AS days,
              paid_at IS NULL AS never_paid
         FROM (
         SELECT pr.id AS buyer_id, pr.name, money.paid_at,
                COALESCE(s.prev_balance + s.total_sales - (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE dsr_id = s.id), pr.current_balance) AS balance,
                GREATEST(COALESCE(owed.since, CASE WHEN s.prev_balance < 1 THEN COALESCE(s.updated_at, s.created_at) END, pr.created_at), corrected.at) AS owes_since
           FROM profiles pr
           LEFT JOIN LATERAL (SELECT id, prev_balance, total_sales, created_at, updated_at FROM dsr_sessions
                               WHERE buyer_id = pr.id AND status = 'IN_PROGRESS' ORDER BY id DESC LIMIT 1) s ON true
           LEFT JOIN LATERAL (SELECT MAX(p.paid_at) AS paid_at FROM payments p JOIN dsr_sessions ps ON ps.id = p.dsr_id
                               WHERE ps.buyer_id = pr.id AND p.method NOT IN (${NOT_MONEY})) money ON true
           -- the first route that left a debt after the last one that left none
           LEFT JOIN LATERAL (SELECT MIN(COALESCE(d.updated_at, d.created_at)) AS since FROM dsr_sessions d
                               WHERE d.buyer_id = pr.id AND d.status = 'SETTLED' AND d.updated_balance >= 1
                                 AND d.id > COALESCE((SELECT MAX(c.id) FROM dsr_sessions c
                                                       WHERE c.buyer_id = pr.id AND c.status = 'SETTLED' AND c.updated_balance < 1), 0)) owed ON true
           -- a debt put in by hand on a clear account
           LEFT JOIN LATERAL (SELECT MAX(created_at) AS at FROM balance_adjustments
                               WHERE profile_id = pr.id AND old_balance < 1 AND new_balance >= 1) corrected ON true
          WHERE NOT pr.hidden
       ) t WHERE balance >= 1 AND now() - GREATEST(paid_at, owes_since) >= interval '${UNPAID_DAYS} days'
       ORDER BY balance DESC`,
    ),
    database.get("SELECT COUNT(*) AS count FROM commission_entries WHERE status = 'WAITING'"),
  ]);

  const runningOut = stock
    .map((r) => ({ id: r.id, name: r.name, stock: r.stock, days: Math.max(0, Math.floor(r.stock / r.per_day)) }))
    .filter((r) => r.days <= LOW_COVER_DAYS)
    .sort((a, b) => a.days - b.days || a.id - b.id);

  return {
    runningOut,
    openRoutes: routes,
    unpaid: unpaid.map((r) => ({ ...r, balance: Math.round(r.balance * 100) / 100 })),
    discountsWaiting: discounts.count,
    limits: { lowCoverDays: LOW_COVER_DAYS, unpaidDays: UNPAID_DAYS },
  };
}
