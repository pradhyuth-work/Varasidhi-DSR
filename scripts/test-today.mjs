// Checks the to-do rules and the sign-in limit against a LOCAL Postgres that has
// db/schema.sql applied. Everything it adds is removed again.
//   DATABASE_URL=postgresql://...@localhost/... SESSION_SECRET=x ADMIN_PASSWORD=a1 USER_PASSWORD=u1 node scripts/test-today.mjs
import assert from "node:assert/strict";
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local database.");
  process.exit(1);
}
const { database: db, pool } = await import("../database.js");
const { buildToday } = await import("../today.js");
const { default: app } = await import("../server.js");

const ids = [];
const ago = (days) => `now() - interval '${days} days'`;
async function buyer(name, balance, madeDaysAgo = 60) {
  const { id } = await db.run(`INSERT INTO profiles (name, current_balance, created_at) VALUES (?, ?, ${ago(madeDaysAgo)})`, [`test ${name}`, balance]);
  ids.push(id);
  return id;
}
async function route(id, { days, left, prev = 0, sales = 0, open = false }) {
  const made = await db.run(
    `INSERT INTO dsr_sessions (buyer_id, date, prev_balance, total_sales, updated_balance, status, created_at, updated_at)
     VALUES (?, '2026-01-01', ?, ?, ?, ?, ${ago(days)}, ${ago(days)})`,
    [id, prev, sales, left ?? 0, open ? "IN_PROGRESS" : "SETTLED"],
  );
  return made.id;
}
const pay = (dsr, method, days, amount = 50) => db.run(`INSERT INTO payments (dsr_id, method, amount, paid_at) VALUES (?, ?, ?, ${ago(days)})`, [dsr, method, amount]);

const server = app.listen(0);
await new Promise((ok) => server.once("listening", ok));
const login = async (password, ip, cookie = "") => {
  const r = await fetch(`http://localhost:${server.address().port}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip, cookie },
    body: JSON.stringify({ password }),
  });
  return { status: r.status, device: (r.headers.getSetCookie().find((c) => c.startsWith("dsr_device=")) || "").split(";")[0] };
};
const { ADMIN_PASSWORD, USER_PASSWORD } = process.env;

try {
  const late = await buyer("late, with a discount today", 1000);
  const lateRoute = await route(late, { days: 20, left: 1000 });
  await pay(lateRoute, "CASH", 11);
  await pay(lateRoute, "DISCOUNT", 0);
  await pay(lateRoute, "EMPTY_PACKETS", 0);
  const commission = await buyer("paid by commission today", 1000);
  const commissionRoute = await route(commission, { days: 20, left: 1000 });
  await pay(commissionRoute, "CASH", 11);
  await pay(commissionRoute, "COMMISSION", 0);
  const fresh = await buyer("added today", 5000, 0);
  const cleared = await buyer("cleared 8 days ago, debt from today", 700);
  await pay(await route(cleared, { days: 8, left: 0 }), "CASH", 8);
  await route(cleared, { days: 0, left: 700 });
  const never = await buyer("owes for 10 days, never paid", 900);
  await route(never, { days: 10, left: 900 });
  const byHand = await buyer("debt put in by hand today", 400);
  await db.run("INSERT INTO balance_adjustments (profile_id, old_balance, new_balance, delta, mode, reason) VALUES (?, 0, 400, 400, 'set', 'test')", [byHand]);

  const today = await buildToday();
  const mine = new Map(today.unpaid.filter((r) => ids.includes(r.buyer_id)).map((r) => [r.buyer_id, r]));
  assert.equal(mine.get(late)?.days, 11, "discount and empty packets are not money in");
  assert.equal(mine.has(commission), false, "a commission entered as a payment is money received");
  assert.equal(mine.has(fresh), false, "a buyer added today is not late");
  assert.equal(mine.has(cleared), false, "the days run from when the new debt began");
  assert.equal(mine.get(never)?.never_paid, true);
  assert.equal(mine.has(byHand), false, "a debt entered by hand today is not late");

  const loaded = await buyer("open route, corrected", 0);
  const open = await route(loaded, { days: 2, open: true });
  const { id: product } = await db.get("SELECT id FROM products ORDER BY id LIMIT 1");
  await db.run("INSERT INTO dispatches (dsr_id, product_id, qty) VALUES (?, ?, 30)", [open, product]);
  await db.run("INSERT INTO dsr_items (dsr_id, product_id, loaded_stock, unit_price) VALUES (?, ?, 12, 1)", [open, product]);
  assert.equal((await buildToday()).openRoutes.find((r) => r.buyer_id === loaded).units, 12, "admin corrections count");

  // Sign-in limit
  const status = async (...a) => (await login(...a)).status;
  for (let i = 0; i < 9; i++) assert.equal(await status(`no${i}`, "203.0.113.1"), 401);
  assert.equal(await status(USER_PASSWORD, "203.0.113.1"), 200, "the manager's own sign-in works");
  assert.equal(await status("no", "203.0.113.1"), 401);
  assert.equal(await status("no", "203.0.113.1"), 429, "the manager's password does not reset the count");
  const { device } = await login(ADMIN_PASSWORD, "203.0.113.2");
  assert.ok(device, "an admin sign-in marks the device");
  assert.equal(await status(ADMIN_PASSWORD, "203.0.113.1", device), 200, "the owner's device is not locked by others' typos");
  assert.equal(await status(ADMIN_PASSWORD, "203.0.113.1", "dsr_device=made-up.mark"), 429, "a made-up mark is ignored");
  assert.equal((await login(USER_PASSWORD, "203.0.113.3")).device, "", "the manager's sign-in does not hand out marks");
  console.log("today and sign-in: all checks passed");
} finally {
  await db.run("DELETE FROM login_attempts WHERE ip LIKE '203.0.113.%' OR ip LIKE 'device:%'").catch(() => {});
  for (const id of ids) {
    await db.run("DELETE FROM dsr_sessions WHERE buyer_id = ?", [id]);
    await db.run("DELETE FROM profiles WHERE id = ?", [id]);
  }
  server.close();
  await pool.end();
}
