// "To do now" on the admin dashboard: what is running out, which routes are
// open, who has not paid lately, and discounts waiting for approval. Read only.
import { database } from "./database.js";
import { ensureCommissions } from "./commissions.js";

// Defaults, not business rules: change them here.
export const LOW_COVER_DAYS = 5; // warn when stock lasts this many days or fewer
export const SPEED_DAYS = 14; // how far back selling speed is measured
export const UNPAID_DAYS = 7; // a buyer who owes money and has not paid for this long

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
              COALESCE(d.qty, 0)::int AS units
         FROM dsr_sessions s JOIN profiles pr ON pr.id = s.buyer_id
         LEFT JOIN LATERAL (SELECT MIN(created_at) AS first_at, SUM(qty) AS qty FROM dispatches WHERE dsr_id = s.id) d ON true
         LEFT JOIN LATERAL (SELECT MIN(paid_at) AS first_at FROM payments WHERE dsr_id = s.id) y ON true
        WHERE s.status = 'IN_PROGRESS' AND COALESCE(d.first_at, y.first_at) IS NOT NULL
        ORDER BY days DESC, pr.name`,
    ),
    // Same balance as the dashboard: an open route's sales and payments count.
    database.all(
      `SELECT * FROM (
         SELECT pr.id AS buyer_id, pr.name,
                COALESCE(s.prev_balance + s.total_sales - (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE dsr_id = s.id), pr.current_balance) AS balance,
                (SELECT FLOOR(EXTRACT(EPOCH FROM now() - MAX(p.paid_at)) / 86400)::int
                   FROM payments p JOIN dsr_sessions ps ON ps.id = p.dsr_id WHERE ps.buyer_id = pr.id) AS days
           FROM profiles pr
           LEFT JOIN LATERAL (SELECT id, prev_balance, total_sales FROM dsr_sessions
                               WHERE buyer_id = pr.id AND status = 'IN_PROGRESS' ORDER BY id DESC LIMIT 1) s ON true
          WHERE NOT pr.hidden
       ) t WHERE balance >= 1 AND (days IS NULL OR days >= ${UNPAID_DAYS})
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
