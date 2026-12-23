import express from "express";
import path from "node:path";
import { gzipSync } from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { database, withTransaction } from "./database.js";
import { teamRouter, portalAdminRouter } from "./team-access.js";
import { ensureSchemes } from "./schemes.js";
import { ensureEmptyPackSkus, syncSkuTypes, copyRates } from "./emptypacks.js";
import { ensureRateSheet } from "./ratesheet.js";
import { allowTry, passed, WINDOW_MINUTES } from "./login-guard.js";
import { buildToday } from "./today.js";
import { commissionRouter, openDiscounts, ensureCommissions, COMMISSION_METHODS } from "./commissions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
const app = express();

// PWA install support. Both files also live in public/, so these must be
// registered BEFORE express.static below — otherwise static would already
// serve them (with its own default headers) and these handlers would never
// run. res.sendFile()'s own default Cache-Control is applied after res.set(),
// so overrides must go through its `headers` option instead to actually stick.
app.get("/manifest.webmanifest", (_req, res) => {
  res.sendFile(path.join(publicDir, "manifest.webmanifest"), {
    headers: { "Content-Type": "application/manifest+json" },
  });
});
// Team page (buyers and team leads). Its own address inside this same app; the
// staff screens at "/" are untouched. Registered before express.static so the
// trailing-slash form also lands here instead of the staff app.
app.get(["/team", "/team/"], (_req, res) => {
  res.sendFile(path.join(publicDir, "team.html"));
});
app.get("/team.webmanifest", (_req, res) => {
  res.sendFile(path.join(publicDir, "team.webmanifest"), {
    headers: { "Content-Type": "application/manifest+json" },
  });
});
app.get("/sw.js", (_req, res) => {
  res.sendFile(path.join(publicDir, "sw.js"), {
    headers: {
      "Content-Type": "application/javascript",
      "Cache-Control": "no-cache",
      "Service-Worker-Allowed": "/",
    },
  });
});

app.use(express.json({ limit: "100kb" }));
app.use(express.static(publicDir, { extensions: ["html"] }));

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const positiveInteger = (value) =>
  Number.isInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const positiveAmount = (value) => {
  const amount = roundMoney(value);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
};
// IST, not the server's own clock/UTC — this business runs on India time, and
// toISOString() is always UTC, which silently dates anything done between
// midnight and ~5:30am IST to the previous day.
const IST_DATE_FORMAT = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" });
const today = () => IST_DATE_FORMAT.format(new Date());
// Admin status is derived from the verified session cookie (set on the request
// by the auth middleware below), NOT from a client-supplied header.
const isAdmin = (req) => req.userRole === "admin";
// Audit-trail attribution. The app has two shared role passwords, not
// individual accounts, so "who" means the role from the verified session
// cookie — never a client-supplied value.
const actorLabel = (req) => (req.userRole === "admin" ? "Admin" : "Store Manager");

function fail(res, status, error) {
  return res.status(status).json({ error });
}

// ---------------------------------------------------------------------------
// Authentication: a signed, HTTP-only session cookie. No external deps — the
// cookie is `role.expiry.hmac`, verified with SESSION_SECRET. Two roles exist:
// "admin" (ADMIN_PASSWORD) and "user" (USER_PASSWORD).
// ---------------------------------------------------------------------------
const SESSION_COOKIE = "dsr_auth";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const isProd = process.env.NODE_ENV === "production";
// This code is public, so the stand-in values work on a local machine only. A
// live site without the real settings refuses sign-ins instead of using them.
const SESSION_SECRET =
  process.env.SESSION_SECRET || (isProd ? null : "dev-insecure-secret-change-in-production");
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || (isProd ? null : "5252");

function signSession(role) {
  const payload = `${role}.${Date.now() + SESSION_TTL_MS}`;
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySession(token) {
  if (!token || !SESSION_SECRET) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [role, exp, sig] = parts;
  const expected = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(`${role}.${exp}`)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Number(exp) < Date.now()) return null;
  if (role !== "admin" && role !== "user") return null;
  return role;
}

function parseCookies(req) {
  const out = {};
  for (const pair of (req.headers.cookie || "").split(";")) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  }
  return out;
}

function setSessionCookie(res, role) {
  const attrs = [
    `${SESSION_COOKIE}=${signSession(role)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isProd) attrs.push("Secure");
  res.setHeader("Set-Cookie", attrs.join("; "));
}

function clearSessionCookie(res) {
  const attrs = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (isProd) attrs.push("Secure");
  res.setHeader("Set-Cookie", attrs.join("; "));
}

// Brings an open route's line prices in line with the schemes in force, so a
// route started before a scheme was switched on still bills at the right price.
async function syncOpenSessionPrices(sessionId) {
  const open = await database.get(
    "SELECT id FROM dsr_sessions WHERE id = ? AND status = 'IN_PROGRESS'",
    [sessionId],
  );
  if (!open) return;
  await ensureSchemes(applyProductPriceUpdate);
  const wanted = await billedPrices(database);
  const items = await database.all(
    "SELECT product_id, unit_price FROM dsr_items WHERE dsr_id = ?",
    [sessionId],
  );
  const current = new Map(items.map((item) => [item.product_id, Number(item.unit_price)]));
  const stale = wanted.filter((p) => current.has(p.id) && current.get(p.id) !== p.unit_price);
  if (!stale.length) return;
  await withTransaction(async (tx) => {
    for (const product of stale) {
      await repriceOpenItems(tx, product.id, product.unit_price, "System");
    }
  });
}

async function getSessionPayload(sessionId) {
  await syncOpenSessionPrices(sessionId);
  const session = await database.get(
    `SELECT id, buyer_id, date, prev_balance, total_sales, total_payments,
            updated_balance, status,
            created_by, created_at, updated_by, updated_at
       FROM dsr_sessions WHERE id = ?`,
    [sessionId],
  );
  if (!session) return null;

  const items = await database.all(
    `SELECT i.id, i.dsr_id, i.product_id, p.name AS product_name,
            p.warehouse_stock, i.opening_stock, i.loaded_stock,
            i.closing_stock, i.qty_sold, i.unit_price, i.line_total,
            i.created_by, i.created_at, i.updated_by, i.updated_at
       FROM dsr_items i
       JOIN products p ON p.id = i.product_id
      WHERE i.dsr_id = ?
      ORDER BY i.product_id`,
    [sessionId],
  );
  const payments = await database.all(
    `SELECT id, dsr_id, method, label_info, amount, created_at, created_by, paid_at
       FROM payments WHERE dsr_id = ? ORDER BY created_at DESC, id DESC`,
    [sessionId],
  );
  // Load-in attribution is read from `dispatches`, not dsr_items.updated_by:
  // closing also updates dsr_items (different columns), which would otherwise
  // overwrite "who did the load-in" with "who did the closing" on the same row.
  // dispatches is append-only and load-in-specific, so its most recent row is
  // an unambiguous "who last added stock to this route, and when".
  const lastDispatch = await database.get(
    `SELECT created_by, created_at FROM dispatches
      WHERE dsr_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
    [sessionId],
  );
  // Never let this list stop a route from opening.
  const discounts = await openDiscounts(session.buyer_id).catch((error) => {
    console.error("Failed to load discounts", error);
    return [];
  });
  return { session, items, payments, discounts, lastDispatch: lastDispatch || null };
}

// `actor` is the role label to stamp on a session/items row THIS call has to
// create (null when called from a read-only context, e.g. just viewing a
// buyer — nothing is attributed to a page view, only to an actual save).
async function getOrCreateActiveSession(buyerId, actor = null) {
  let session = await database.get(
    `SELECT id FROM dsr_sessions
      WHERE buyer_id = ? AND status = 'IN_PROGRESS'
      ORDER BY id DESC LIMIT 1`,
    [buyerId],
  );
  if (session) await syncOpenSessionPrices(session.id);
  if (!session) {
    const profile = await database.get(
      "SELECT id, current_balance FROM profiles WHERE id = ?",
      [buyerId],
    );
    if (!profile) return null;
    const created = await database.run(
      `INSERT INTO dsr_sessions
        (buyer_id, date, prev_balance, total_sales, total_payments, updated_balance, status, created_by)
       VALUES (?, ?, ?, 0, 0, ?, 'IN_PROGRESS', ?)`,
      [buyerId, today(), profile.current_balance, profile.current_balance, actor],
    );
    await ensureSchemes(applyProductPriceUpdate);
    const products = await billedPrices(database);
    // Find the most recently SETTLED session for this buyer so we can carry
    // its closing stocks forward as the opening stocks for this new session.
    const lastSettled = await database.get(
      `SELECT id FROM dsr_sessions
        WHERE buyer_id = ? AND status = 'SETTLED'
        ORDER BY id DESC LIMIT 1`,
      [buyerId],
    );
    const prevClosingMap = new Map();
    if (lastSettled) {
      const prevItems = await database.all(
        "SELECT product_id, closing_stock FROM dsr_items WHERE dsr_id = ?",
        [lastSettled.id],
      );
      for (const item of prevItems) {
        prevClosingMap.set(item.product_id, item.closing_stock ?? 0);
      }
    }
    for (const product of products) {
      const openingStock = prevClosingMap.get(product.id) ?? 0;
      await database.run(
        `INSERT INTO dsr_items
          (dsr_id, product_id, opening_stock, loaded_stock, closing_stock,
           qty_sold, unit_price, line_total, created_by)
         VALUES (?, ?, ?, 0, ?, 0, ?, 0, ?)`,
        [created.id, product.id, openingStock, openingStock, product.unit_price, actor],
      );
    }
    session = { id: created.id };
  }
  return session.id;
}

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

// Team logins (read-only, units only) have their own session and answer for
// themselves, so they are mounted BEFORE the staff gate and never reach it.
app.use("/api/team", teamRouter);

// Gate every /api route behind a valid session, except health and login.
app.use("/api", (req, res, next) => {
  const p = req.path;
  if (p === "/login" || p === "/api/login" || p === "/health" || p === "/api/health") {
    return next();
  }
  const role = verifySession(parseCookies(req)[SESSION_COOKIE]);
  if (!role) return fail(res, 401, "Please sign in.");
  req.userRole = role;
  next();
});

// Admin-only management of team logins (checked inside the router).
app.use("/api/portal-accounts", portalAdminRouter);

// Compares without giving away, through timing, how much of a guess was right.
const samePassword = (given, real) =>
  Boolean(real) && crypto.timingSafeEqual(
    crypto.createHash("sha256").update(given).digest(),
    crypto.createHash("sha256").update(real).digest(),
  );

// Sign in: the submitted password decides the role (admin vs user).
app.post("/api/login", async (req, res) => {
  if (!SESSION_SECRET || !ADMIN_PASSWORD) {
    return fail(res, 503, "Sign-in is not set up. Add ADMIN_PASSWORD and SESSION_SECRET in Vercel and redeploy.");
  }
  const password = String(req.body?.password || "");
  if (!password) return fail(res, 401, "Incorrect password.");
  const attempt = await allowTry(req, SESSION_SECRET);
  if (!attempt) {
    return fail(res, 429, `Too many wrong passwords. Wait ${WINDOW_MINUTES} minutes and try again.`);
  }
  let role = null;
  if (samePassword(password, ADMIN_PASSWORD)) role = "admin";
  else if (samePassword(password, process.env.USER_PASSWORD)) role = "user";
  if (!role) return fail(res, 401, "Incorrect password.");
  setSessionCookie(res, role);
  await passed(req, res, attempt, role, SESSION_SECRET, isProd);
  res.json({ role });
});

app.post("/api/logout", (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

// Current session role — the frontend calls this on load to decide what to show.
app.get("/api/me", (req, res) => res.json({ role: req.userRole }));

app.get("/api/profiles", async (_req, res) => {
  try {
    // `hidden` ships to every caller; the client decides where hidden buyers
    // should still appear (reports, history) and where they should not (the
    // day-to-day buyer picker).
    // `live_balance` additionally accounts for a buyer's open (not yet
    // settled) route: current_balance only moves at settlement, so a buyer
    // mid-route would otherwise look stuck at their pre-route balance. Falls
    // back to current_balance when there's no open route.
    const profiles = await database.all(
      `SELECT p.id, p.name, p.current_balance, p.hidden,
              p.created_by, p.created_at, p.updated_by, p.updated_at,
              COALESCE(s.prev_balance + s.total_sales - pay.total_payments, p.current_balance) AS live_balance
         FROM profiles p
         LEFT JOIN LATERAL (
           SELECT id, prev_balance, total_sales
             FROM dsr_sessions
            WHERE buyer_id = p.id AND status = 'IN_PROGRESS'
            ORDER BY id DESC
            LIMIT 1
         ) s ON true
         LEFT JOIN LATERAL (
           SELECT COALESCE(SUM(amount), 0) AS total_payments
             FROM payments WHERE dsr_id = s.id
         ) pay ON true
        ORDER BY p.id`,
    );
    for (const p of profiles) p.live_balance = roundMoney(p.live_balance);
    res.json({ profiles });
  } catch (error) {
    console.error("Failed to list profiles", error);
    fail(res, 500, "Unable to load buyer profiles.");
  }
});

app.post("/api/profiles", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can add buyer profiles.");
  const name = String(req.body?.name || "").trim();
  const currentBalance = roundMoney(req.body?.currentBalance ?? 1250);
  if (!name || name.length > 120) return fail(res, 400, "A buyer name is required.");
  if (!Number.isFinite(currentBalance) || currentBalance < 0) {
    return fail(res, 400, "Opening balance must be zero or greater.");
  }
  try {
    const created = await database.run(
      "INSERT INTO profiles (name, current_balance, created_by) VALUES (?, ?, ?)",
      [name, currentBalance, actorLabel(req)],
    );
    res.status(201).json(await database.get(
      "SELECT id, name, current_balance, hidden, created_by, created_at, updated_by, updated_at FROM profiles WHERE id = ?",
      [created.id],
    ));
  } catch (error) {
    console.error("Failed to create profile", error);
    fail(res, 500, "Unable to create buyer profile.");
  }
});

const MAX_BULK_PROFILES = 100;

// Onboard many buyers at once — each with an opening ledger balance and
// (optionally) stock they're already holding, e.g. buyers being migrated in
// from a paper ledger or another system.
//
// "Stock already on hand" is modeled as a SETTLED day-zero session dated
// today, one dsr_items row per product (opening = loaded = closing = the
// given quantity, qty_sold = 0). This isn't a special case: it's exactly the
// shape a normal settled session has, so every existing code path that reads
// "a buyer's stock" — starting their next real route (getOrCreateActiveSession
// carries closing_stock forward as the new session's opening_stock), the
// profile-stock report, settlement history — picks it up with no changes.
// Warehouse totals are untouched: this stock already left the warehouse
// before this system existed, so it was never dispatched from here.
//
// The whole batch is one transaction: either every buyer is created or none
// are, so a bad row can't leave a partial import behind.
app.post("/api/profiles/bulk", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can add buyer profiles.");
  const rawProfiles = Array.isArray(req.body?.profiles) ? req.body.profiles : [];
  if (rawProfiles.length === 0) return fail(res, 400, "Add at least one buyer.");
  if (rawProfiles.length > MAX_BULK_PROFILES) {
    return fail(res, 400, `A bulk upload can hold at most ${MAX_BULK_PROFILES} buyers.`);
  }

  const parsed = [];
  for (const [index, entry] of rawProfiles.entries()) {
    const name = String(entry?.name || "").trim();
    if (!name || name.length > 120) {
      return fail(res, 400, `Row ${index + 1}: a buyer name (max 120 characters) is required.`);
    }
    const currentBalance = roundMoney(entry?.currentBalance ?? 0);
    if (!Number.isFinite(currentBalance) || currentBalance < 0) {
      return fail(res, 400, `Row ${index + 1} (${name}): opening balance must be zero or greater.`);
    }
    const stockMap = new Map();
    for (const line of Array.isArray(entry?.stock) ? entry.stock : []) {
      const productId = positiveInteger(line?.productId);
      const qty = positiveInteger(line?.qty);
      if (productId === null || productId < 1 || qty === null) {
        return fail(res, 400, `Row ${index + 1} (${name}): invalid stock quantity.`);
      }
      stockMap.set(productId, (stockMap.get(productId) || 0) + qty);
    }
    parsed.push({ name, currentBalance, stockMap });
  }

  try {
    const actor = actorLabel(req);
    await ensureSchemes(applyProductPriceUpdate);
    const createdProfiles = await withTransaction(async (tx) => {
      const products = await billedPrices(tx);
      const productIds = new Set(products.map((p) => p.id));
      const results = [];
      for (const entry of parsed) {
        for (const productId of entry.stockMap.keys()) {
          if (!productIds.has(productId)) {
            throw new Error(`${entry.name}: product ${productId} was not found.`);
          }
        }
        const profileRow = await tx.run(
          "INSERT INTO profiles (name, current_balance, created_by) VALUES (?, ?, ?)",
          [entry.name, entry.currentBalance, actor],
        );
        const sessionRow = await tx.run(
          `INSERT INTO dsr_sessions
            (buyer_id, date, prev_balance, total_sales, total_payments, updated_balance, status, created_by)
           VALUES (?, ?, ?, 0, 0, ?, 'SETTLED', ?)`,
          [profileRow.id, today(), entry.currentBalance, entry.currentBalance, actor],
        );
        for (const product of products) {
          const qty = entry.stockMap.get(product.id) || 0;
          await tx.run(
            `INSERT INTO dsr_items
              (dsr_id, product_id, opening_stock, loaded_stock, closing_stock,
               qty_sold, unit_price, line_total, created_by)
             VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?)`,
            [sessionRow.id, product.id, qty, qty, qty, product.unit_price, actor],
          );
        }
        results.push({ id: profileRow.id, name: entry.name, current_balance: entry.currentBalance });
      }
      return results;
    });
    res.status(201).json({ profiles: createdProfiles, count: createdProfiles.length });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to add buyer profiles.";
    fail(res, /not found/i.test(message) ? 404 : 400, message);
  }
});

// Rename a buyer. The name is display-only — every join is on profiles.id — so
// renaming rewrites history's label without disturbing any figures.
app.patch("/api/profiles/:id/name", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can rename buyer profiles.");
  const profileId = positiveInteger(req.params.id);
  if (profileId === null || profileId < 1) return fail(res, 400, "Invalid profile id.");
  const name = String(req.body?.name || "").trim();
  if (!name || name.length > 120) return fail(res, 400, "A buyer name is required.");
  try {
    const result = await database.run(
      "UPDATE profiles SET name = ?, updated_by = ?, updated_at = now() WHERE id = ?",
      [name, actorLabel(req), profileId],
    );
    if (!result.changes) return fail(res, 404, "Buyer profile not found.");
    res.json(await database.get(
      "SELECT id, name, current_balance, hidden, created_by, created_at, updated_by, updated_at FROM profiles WHERE id = ?",
      [profileId],
    ));
  } catch (error) {
    console.error("Failed to rename profile", error);
    fail(res, 500, "Unable to rename the buyer profile.");
  }
});

// Hide / unhide a buyer. Nothing is deleted: the row, its sessions, and its
// ledger balance all stay put, so historical reports are unaffected. An
// in-progress route blocks hiding, otherwise the session would be stranded
// out of reach of the buyer picker.
app.patch("/api/profiles/:id/hidden", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can hide buyer profiles.");
  const profileId = positiveInteger(req.params.id);
  if (profileId === null || profileId < 1) return fail(res, 400, "Invalid profile id.");
  if (typeof req.body?.hidden !== "boolean") {
    return fail(res, 400, "hidden must be true or false.");
  }
  const hidden = req.body.hidden;
  try {
    const profile = await database.get("SELECT id FROM profiles WHERE id = ?", [profileId]);
    if (!profile) return fail(res, 404, "Buyer profile not found.");
    if (hidden) {
      const open = await database.get(
        "SELECT id FROM dsr_sessions WHERE buyer_id = ? AND status = 'IN_PROGRESS'",
        [profileId],
      );
      if (open) {
        return fail(res, 409, "Settle this buyer's open route before hiding them.");
      }
    }
    await database.run(
      "UPDATE profiles SET hidden = ?, updated_by = ?, updated_at = now() WHERE id = ?",
      [hidden, actorLabel(req), profileId],
    );
    res.json(await database.get(
      "SELECT id, name, current_balance, hidden, created_by, created_at, updated_by, updated_at FROM profiles WHERE id = ?",
      [profileId],
    ));
  } catch (error) {
    console.error("Failed to change profile visibility", error);
    fail(res, 500, "Unable to update the buyer profile.");
  }
});

// Correct a buyer's ledger balance. Mirrors the warehouse-stock correction:
// "set" writes an exact figure, "adjust" applies a delta, and every change is
// written to balance_adjustments. A reason is REQUIRED — this moves money, so
// an unexplained correction is not accepted.
//
// Refused while the buyer has an IN_PROGRESS route. That session snapshotted
// prev_balance when it was created, and settling recomputes current_balance
// from that snapshot — so a correction made mid-route would be silently
// overwritten at settle time. Settling first keeps the ledger auditable.
app.patch("/api/profiles/:id/balance", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can correct ledger balances.");
  const profileId = positiveInteger(req.params.id);
  if (profileId === null || profileId < 1) return fail(res, 400, "Invalid profile id.");
  const mode = req.body?.mode === "adjust" ? "adjust" : "set";
  const reason = String(req.body?.reason || "").trim().slice(0, 200);
  if (!reason) return fail(res, 400, "A reason is required for a ledger correction.");
  const rawValue = roundMoney(req.body?.value);
  if (!Number.isFinite(rawValue)) {
    return fail(res, 400, "A valid amount is required.");
  }
  if (mode === "adjust" && rawValue === 0) {
    return fail(res, 400, "Enter a non-zero amount to adjust by.");
  }
  try {
    const open = await database.get(
      "SELECT id FROM dsr_sessions WHERE buyer_id = ? AND status = 'IN_PROGRESS'",
      [profileId],
    );
    if (open) {
      return fail(res, 409, "Settle this buyer's open route before correcting their balance.");
    }
    const actor = actorLabel(req);
    const result = await withTransaction(async (tx) => {
      const profile = await tx.get(
        "SELECT id, current_balance FROM profiles WHERE id = ?",
        [profileId],
      );
      if (!profile) return { notFound: true };
      const oldBalance = roundMoney(profile.current_balance);
      // Ledger balances are legitimately negative (buyer in credit), so unlike
      // warehouse stock there is no floor to clamp against.
      const newBalance = mode === "set" ? rawValue : roundMoney(oldBalance + rawValue);
      await tx.run(
        "UPDATE profiles SET current_balance = ?, updated_by = ?, updated_at = now() WHERE id = ?",
        [newBalance, actor, profileId],
      );
      await tx.run(
        `INSERT INTO balance_adjustments
           (profile_id, old_balance, new_balance, delta, mode, reason, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [profileId, oldBalance, newBalance, roundMoney(newBalance - oldBalance), mode, reason, actor],
      );
      return { oldBalance, newBalance };
    });
    if (result.notFound) return fail(res, 404, "Buyer profile not found.");
    res.json(await database.get(
      "SELECT id, name, current_balance, hidden, created_by, created_at, updated_by, updated_at FROM profiles WHERE id = ?",
      [profileId],
    ));
  } catch (error) {
    console.error("Failed to correct ledger balance", error);
    fail(res, 500, "Unable to correct the ledger balance.");
  }
});

app.get("/api/balance-adjustments", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can view ledger correction history.");
  try {
    res.json({ adjustments: await database.all(
      `SELECT b.id, b.profile_id, p.name AS profile_name, b.old_balance,
              b.new_balance, b.delta, b.mode, b.reason, b.created_at, b.created_by
         FROM balance_adjustments b
         LEFT JOIN profiles p ON p.id = b.profile_id
        ORDER BY b.created_at DESC, b.id DESC LIMIT 200`,
    ) });
  } catch (error) {
    console.error("Failed to list balance adjustments", error);
    fail(res, 500, "Unable to load ledger correction history.");
  }
});

app.delete("/api/profiles/:id", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can delete buyer profiles.");
  const profileId = positiveInteger(req.params.id);
  if (profileId === null || profileId < 1) return fail(res, 400, "Invalid profile id.");
  const force = req.query.force === "true";
  try {
    const profile = await database.get("SELECT id FROM profiles WHERE id = ?", [profileId]);
    if (!profile) return fail(res, 404, "Buyer profile not found.");
    const history = await database.get(
      "SELECT COUNT(*) AS count FROM dsr_sessions WHERE buyer_id = ?",
      [profileId],
    );
    if (Number(history?.count) > 0 && !force) {
      return fail(res, 409, "Profiles with route history cannot be deleted.");
    }
    // Force delete cascades the buyer's entire history. dsr_items and payments
    // cascade off dsr_sessions automatically; stock_returns do not, so clear
    // those first. All inside one transaction.
    await withTransaction(async (tx) => {
      await tx.run(
        "DELETE FROM stock_returns WHERE dsr_id IN (SELECT id FROM dsr_sessions WHERE buyer_id = ?)",
        [profileId],
      );
      await tx.run("DELETE FROM dsr_sessions WHERE buyer_id = ?", [profileId]);
      await tx.run("DELETE FROM profiles WHERE id = ?", [profileId]);
    });
    res.status(204).end();
  } catch (error) {
    console.error("Failed to delete profile", error);
    fail(res, 500, "Unable to delete buyer profile.");
  }
});

const PRODUCT_COLUMNS =
  "id, name, warehouse_stock, unit_price, scheme_price, scheme_enabled, created_by, created_at, updated_by, updated_at";

// The scheme columns must exist before any product route reads them.
app.use(["/api/products", "/api/schemes"], async (_req, res, next) => {
  try {
    await ensureSchemes(applyProductPriceUpdate);
    await ensureEmptyPackSkus(); // product ids are linked from the empty pack scheme
    next();
  } catch (error) {
    console.error("Failed to prepare product schemes", error);
    fail(res, 500, "Unable to prepare the product master.");
  }
});

const schemeMasterOn = async (db = database) => {
  const row = await db.get("SELECT value FROM app_settings WHERE key = 'scheme_master'");
  return row?.value !== "off"; // on until switched off
};

// The price a DSR line is billed at: the scheme price while this product's
// scheme and the master switch are both on, otherwise the normal unit price.
const billedPrice = (product, master) =>
  master && product.scheme_enabled && product.scheme_price != null
    ? Number(product.scheme_price)
    : Number(product.unit_price);

// Every product with unit_price replaced by the price it is billed at today.
async function billedPrices(db) {
  const master = await schemeMasterOn(db);
  const rows = await db.all(
    "SELECT id, unit_price, scheme_price, scheme_enabled FROM products ORDER BY id",
  );
  return rows.map((row) => ({ id: row.id, unit_price: billedPrice(row, master) }));
}

// Moves the open (IN_PROGRESS) route lines of one product to the price it is
// billed at now, and refreshes those sessions' totals. Settled sessions are
// never touched, same as a rate change.
async function repriceOpenItems(tx, productId, price, actor) {
  const openItems = await tx.all(
    `SELECT di.id, di.dsr_id, di.qty_sold
       FROM dsr_items di
       JOIN dsr_sessions s ON s.id = di.dsr_id
      WHERE di.product_id = ? AND s.status = 'IN_PROGRESS' AND di.unit_price <> ?`,
    [productId, price],
  );
  const affectedSessionIds = new Set();
  for (const item of openItems) {
    const lineTotal = roundMoney((item.qty_sold || 0) * price);
    await tx.run(
      "UPDATE dsr_items SET unit_price = ?, line_total = ?, updated_by = ?, updated_at = now() WHERE id = ?",
      [price, lineTotal, actor, item.id],
    );
    affectedSessionIds.add(item.dsr_id);
  }
  for (const dsrId of affectedSessionIds) {
    const totals = await tx.get(
      "SELECT COALESCE(SUM(line_total), 0) AS total_sales FROM dsr_items WHERE dsr_id = ?",
      [dsrId],
    );
    await tx.run(
      "UPDATE dsr_sessions SET total_sales = ?, updated_by = ?, updated_at = now() WHERE id = ?",
      [roundMoney(totals.total_sales), actor, dsrId],
    );
  }
}

app.patch("/api/schemes/master", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can change schemes.");
  const enabled = req.body?.enabled;
  if (typeof enabled !== "boolean") return fail(res, 400, "Say whether schemes are on or off.");
  try {
    // Only this setting changes, so each product keeps its own switch; open
    // route lines move to the price now in force.
    const actor = actorLabel(req);
    await withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO app_settings (key, value) VALUES ('scheme_master', ?)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value RETURNING key`,
        [enabled ? "on" : "off"],
      );
      const withSchemes = await tx.all(
        "SELECT id, unit_price, scheme_price, scheme_enabled FROM products WHERE scheme_price IS NOT NULL ORDER BY id",
      );
      for (const product of withSchemes) {
        await repriceOpenItems(tx, product.id, billedPrice(product, enabled), actor);
      }
    });
    res.json({ schemeMaster: enabled });
  } catch (error) {
    console.error("Failed to update the master scheme switch", error);
    fail(res, 500, "Unable to update the master scheme switch.");
  }
});

app.patch("/api/products/:id/scheme", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can change schemes.");
  const productId = positiveInteger(req.params.id);
  const { enabled, schemePrice } = req.body || {};
  const hasPrice = schemePrice !== undefined;
  const price = schemePrice === null ? null : positiveAmount(schemePrice);
  if (
    productId === null || productId < 1 ||
    (enabled !== undefined && typeof enabled !== "boolean") ||
    (hasPrice && schemePrice !== null && price === null) ||
    (enabled === undefined && !hasPrice)
  ) {
    return fail(res, 400, "A valid product and a positive scheme price or switch setting are required.");
  }
  try {
    const outcome = await withTransaction(async (tx) => {
      const current = await tx.get(
        "SELECT scheme_price, scheme_enabled FROM products WHERE id = ? FOR UPDATE",
        [productId],
      );
      if (!current) return { status: 404, error: "Product not found." };
      const nextPrice = hasPrice ? price : current.scheme_price;
      if (enabled === true && nextPrice === null) {
        return { status: 400, error: "Set a scheme price before switching the scheme on." };
      }
      // Removing the price also switches the scheme off.
      const nextEnabled = nextPrice === null ? false : enabled ?? current.scheme_enabled;
      await tx.run(
        "UPDATE products SET scheme_price = ?, scheme_enabled = ?, updated_by = ?, updated_at = now() WHERE id = ?",
        [nextPrice, nextEnabled, actorLabel(req), productId],
      );
      const fresh = await tx.get(
        "SELECT unit_price, scheme_price, scheme_enabled FROM products WHERE id = ?",
        [productId],
      );
      await repriceOpenItems(tx, productId, billedPrice(fresh, await schemeMasterOn(tx)), actorLabel(req));
      return { product: await tx.get(`SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = ?`, [productId]) };
    });
    if (outcome.error) return fail(res, outcome.status, outcome.error);
    res.json(outcome.product);
  } catch (error) {
    console.error("Failed to update product scheme", error);
    fail(res, 500, "Unable to update the product scheme.");
  }
});

app.get("/api/products", async (_req, res) => {
  try {
    res.json({ schemeMaster: await schemeMasterOn(), products: await database.all(
      `SELECT ${PRODUCT_COLUMNS} FROM products ORDER BY id`,
    ) });
  } catch (error) {
    console.error("Failed to list products", error);
    fail(res, 500, "Unable to load the product master.");
  }
});

// Every table holding a products.id foreign key. All four are DEFERRABLE
// INITIALLY DEFERRED (see db/schema.sql), so children can be repointed before
// the parent PK moves; the constraints are validated at COMMIT.
const PRODUCT_CHILD_TABLES = ["dsr_items", "purchases", "stock_returns", "stock_adjustments", "dispatches"];

// Renumbering also carries the empty pack link. It is not in the list above
// because deleting a product must keep that row and its collection history.
const PRODUCT_ID_TABLES = [...PRODUCT_CHILD_TABLES, "empty_pack_types"];

// Make room at startId by shifting that product and everything after it up by
// one, carrying all child rows along.
//
// This cannot be done as a single `id = id + 1`: products_pkey and
// dsr_items' UNIQUE (dsr_id, product_id) are NOT deferrable, so a row moving
// 29 -> 30 collides with the existing 30 the moment it is written. Instead park
// the whole affected range above the current maximum, then land it one higher —
// the destination range is empty by then, so no row ever collides.
async function shiftProductIdsFrom(tx, startId) {
  const { max } = await tx.get("SELECT COALESCE(MAX(id), 0) AS max FROM products");
  const park = Number(max) + 1000;
  for (const table of PRODUCT_ID_TABLES) {
    await tx.run(`UPDATE ${table} SET product_id = product_id + ? WHERE product_id >= ?`, [park, startId]);
  }
  await tx.run("UPDATE products SET id = id + ? WHERE id >= ?", [park, startId]);
  for (const table of PRODUCT_ID_TABLES) {
    await tx.run(`UPDATE ${table} SET product_id = product_id - ? + 1 WHERE product_id > ?`, [park, park]);
  }
  await tx.run("UPDATE products SET id = id - ? + 1 WHERE id > ?", [park, park]);
}

// Explicit ids (custom inserts, shifts, renumbering) never advance the identity
// sequence, so it drifts behind MAX(id) and the next auto-assigned id collides
// with a live row. Re-point it after any operation that writes ids by hand.
async function resyncProductSequence(tx) {
  await tx.run(
    `SELECT setval(pg_get_serial_sequence('products', 'id'),
                   GREATEST((SELECT COALESCE(MAX(id), 1) FROM products), 1))`,
  );
}

app.post("/api/products", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can add products.");
  const name = String(req.body?.name || "").trim();
  const initialStock = positiveInteger(req.body?.initialStock);
  const unitPrice = positiveAmount(req.body?.unitPrice);
  const customId = req.body?.customId != null ? positiveInteger(req.body.customId) : null;
  if (!name || name.length > 120 || initialStock === null || unitPrice === null) {
    return fail(res, 400, "Product name, whole-number stock, and positive unit price are required.");
  }
  if (req.body?.customId != null && customId === null) {
    return fail(res, 400, "Product ID must be a positive whole number.");
  }
  try {
    const actor = actorLabel(req);
    const outcome = await withTransaction(async (tx) => {
      let newId = customId;
      let shifted = 0;
      if (customId !== null) {
        const occupied = await tx.get("SELECT id FROM products WHERE id = ?", [customId]);
        if (occupied) {
          // Insert-at-position: the requested id is taken, so that product and
          // every one after it slide up by one to open the slot.
          const { count } = await tx.get(
            "SELECT COUNT(*)::int AS count FROM products WHERE id >= ?",
            [customId],
          );
          shifted = Number(count);
          await shiftProductIdsFrom(tx, customId);
        }
        await tx.run(
          "INSERT INTO products (id, name, warehouse_stock, unit_price, created_by) VALUES (?, ?, ?, ?, ?)",
          [customId, name, initialStock, unitPrice, actor],
        );
      } else {
        // Guard against a sequence that has drifted behind MAX(id), which would
        // otherwise hand out an id that is already taken.
        await resyncProductSequence(tx);
        const created = await tx.run(
          "INSERT INTO products (name, warehouse_stock, unit_price, created_by) VALUES (?, ?, ?, ?)",
          [name, initialStock, unitPrice, actor],
        );
        newId = created.id;
      }
      await resyncProductSequence(tx);
      // Backfill a dsr_items row into every currently open session so the new
      // product appears in load-in and closing tables without restarting a route.
      const openSessions = await tx.all(
        "SELECT id FROM dsr_sessions WHERE status = 'IN_PROGRESS'",
      );
      for (const session of openSessions) {
        await tx.run(
          `INSERT INTO dsr_items
            (dsr_id, product_id, opening_stock, loaded_stock, closing_stock,
             qty_sold, unit_price, line_total, created_by)
           VALUES (?, ?, 0, 0, 0, 0, ?, 0, ?)
           ON CONFLICT (dsr_id, product_id) DO NOTHING`,
          [session.id, newId, unitPrice, actor],
        );
      }
      return { newId, shifted };
    });
    const product = await database.get(
      `SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = ?`,
      [outcome.newId],
    );
    res.status(201).json({ ...product, shifted: outcome.shifted });
  } catch (error) {
    if (error?.code === "23505") return fail(res, 409, "A product with that name already exists.");
    console.error("Failed to create product", error);
    fail(res, 500, "Unable to create product.");
  }
});

app.patch("/api/products/:id/product-id", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can change product IDs.");
  const oldId = positiveInteger(req.params.id);
  const newId = positiveInteger(req.body?.newId);
  if (oldId === null || newId === null || newId < 1) {
    return fail(res, 400, "Valid old and new product IDs are required.");
  }
  if (oldId === newId) return fail(res, 400, "New ID is the same as the current ID.");
  try {
    const product = await database.get(`SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = ?`, [oldId]);
    if (!product) return fail(res, 404, "Product not found.");
    const conflict = await database.get("SELECT id FROM products WHERE id = ?", [newId]);
    if (conflict) return fail(res, 409, `Product ID ${newId} is already in use.`);
    // Cascade update all FK references inside a transaction. The product_id
    // foreign keys are DEFERRABLE INITIALLY DEFERRED (see db/schema.sql) so the
    // children can be repointed to newId before the parent PK row exists; the
    // constraints are validated at COMMIT.
    await withTransaction(async (tx) => {
      // Every child table must be repointed. Missing one leaves an orphan whose
      // deferred FK fails at COMMIT and aborts the whole change.
      for (const table of PRODUCT_ID_TABLES) {
        await tx.run(`UPDATE ${table} SET product_id = ? WHERE product_id = ?`, [newId, oldId]);
      }
      await tx.run("UPDATE products SET id = ? WHERE id = ?", [newId, oldId]);
      await resyncProductSequence(tx);
    });
    res.json({ id: newId, name: product.name, warehouse_stock: product.warehouse_stock, unit_price: product.unit_price });
  } catch (error) {
    if (error?.code === "23505") return fail(res, 409, `Product ID ${newId} is already in use.`);
    console.error("Failed to change product ID", error);
    fail(res, 500, "Unable to change product ID.");
  }
});

// Updates a product's unit price and re-prices it on every route that hasn't
// settled yet — both ones still being loaded/sold (qty_sold 0, line_total
// follows once closed) and ones already closed for the day but awaiting
// settlement (qty_sold known now, so re-total immediately). Settled sessions
// are left untouched: their ledger and the buyer's current_balance are
// already finalised, and rewriting them would desync from payments already
// recorded against that total.
//
// Shared by every price-change entry point (the rate table's "Save rate",
// and a CSV-driven inward bill that optionally carries a new price per line)
// so this guarantee applies no matter which one was used. Returns false if
// the product didn't exist (nothing to update).
async function applyProductPriceUpdate(tx, productId, unitPrice, actor) {
  const result = await tx.run(
    "UPDATE products SET unit_price = ?, updated_by = ?, updated_at = now() WHERE id = ?",
    [unitPrice, actor, productId],
  );
  if (!result.changes) return false;

  // Open route lines follow the price now in force, which is the scheme price
  // while that scheme is on, so a rate change never overrides a live scheme.
  const product = await tx.get(
    "SELECT unit_price, scheme_price, scheme_enabled FROM products WHERE id = ?",
    [productId],
  );
  await repriceOpenItems(tx, productId, billedPrice(product, await schemeMasterOn(tx)), actor);
  return true;
}

app.patch("/api/products/:id/rate", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can update product rates.");
  const productId = positiveInteger(req.params.id);
  const unitPrice = positiveAmount(req.body?.unitPrice);
  if (productId === null || productId < 1 || unitPrice === null) {
    return fail(res, 400, "A valid product and positive unit price are required.");
  }
  try {
    const product = await withTransaction(async (tx) => {
      const changed = await applyProductPriceUpdate(tx, productId, unitPrice, actorLabel(req));
      if (!changed) return null;
      return tx.get(
        `SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = ?`,
        [productId],
      );
    });
    if (!product) return fail(res, 404, "Product not found.");
    res.json(product);
  } catch (error) {
    console.error("Failed to update product rate", error);
    fail(res, 500, "Unable to update product rate.");
  }
});

const MAX_RATE_LINES = 50;

// Bulk rate update (CSV upload from Rate & product master). Applies each
// {productId, unitPrice} line in one transaction, reusing the same
// re-price-open-routes logic as the single-product PATCH above.
app.post("/api/products/bulk-rate", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can update product rates.");
  const rawLines = Array.isArray(req.body?.lines) ? req.body.lines : [];
  if (rawLines.length === 0) return fail(res, 400, "At least one rate line is required.");
  if (rawLines.length > MAX_RATE_LINES) {
    return fail(res, 400, `A rate update can hold at most ${MAX_RATE_LINES} lines.`);
  }
  const lines = [];
  for (const [index, line] of rawLines.entries()) {
    const productId = positiveInteger(line?.productId);
    const unitPrice = positiveAmount(line?.unitPrice);
    if (productId === null || productId < 1 || unitPrice === null) {
      return fail(res, 400, rawLines.length === 1
        ? "A valid product and positive unit price are required."
        : `Line ${index + 1}: choose a product and enter a positive unit price.`);
    }
    lines.push({ productId, unitPrice });
  }
  try {
    const actor = actorLabel(req);
    const updatedIds = await withTransaction(async (tx) => {
      const ids = [];
      for (const [index, line] of lines.entries()) {
        const changed = await applyProductPriceUpdate(tx, line.productId, line.unitPrice, actor);
        if (!changed) {
          throw new Error(lines.length === 1
            ? "Product not found."
            : `Line ${index + 1}: product not found.`);
        }
        ids.push(line.productId);
      }
      return ids;
    });
    const products = await database.all(
      `SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = ANY(?::int[]) ORDER BY id`,
      [updatedIds],
    );
    res.json({ updatedCount: updatedIds.length, products });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to update product rates.";
    fail(res, /not found/i.test(message) ? 404 : 400, message);
  }
});

// Shared by both the single-product stock PATCH and the CSV bulk-stock
// endpoint below. mode "set" writes an absolute count; mode "adjust" applies
// a signed delta. Every change is logged to stock_adjustments with a reason.
async function applyStockAdjustment(tx, productId, mode, rawValue, reason, actor) {
  const product = await tx.get(
    "SELECT id, warehouse_stock FROM products WHERE id = ?",
    [productId],
  );
  if (!product) return { notFound: true };
  const oldStock = product.warehouse_stock;
  const newStock = mode === "set" ? rawValue : oldStock + rawValue;
  if (newStock < 0) {
    return { invalid: "Resulting stock cannot be negative." };
  }
  await tx.run(
    "UPDATE products SET warehouse_stock = ?, updated_by = ?, updated_at = now() WHERE id = ?",
    [newStock, actor, productId],
  );
  await tx.run(
    `INSERT INTO stock_adjustments (product_id, old_stock, new_stock, delta, mode, reason, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [productId, oldStock, newStock, newStock - oldStock, mode, reason, actor],
  );
  return { oldStock, newStock };
}

app.patch("/api/products/:id/stock", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can adjust warehouse stock.");
  const productId = positiveInteger(req.params.id);
  const mode = req.body?.mode === "adjust" ? "adjust" : "set";
  const reason = String(req.body?.reason || "").trim().slice(0, 200);
  const rawValue = Number(req.body?.value);
  if (productId === null || productId < 1 || !Number.isInteger(rawValue)) {
    return fail(res, 400, "A valid product and whole-number value are required.");
  }
  try {
    const result = await withTransaction((tx) => applyStockAdjustment(tx, productId, mode, rawValue, reason, actorLabel(req)));
    if (result.notFound) return fail(res, 404, "Product not found.");
    if (result.invalid) return fail(res, 400, result.invalid);
    res.json(await database.get(
      `SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = ?`,
      [productId],
    ));
  } catch (error) {
    console.error("Failed to adjust stock", error);
    fail(res, 500, "Unable to adjust warehouse stock.");
  }
});

const MAX_STOCK_LINES = 50;

// Bulk warehouse-stock correction (CSV upload from Rate & product master).
// Every line is applied as an absolute "set" count in one transaction, reusing
// the same audit-trail logic as the single-product PATCH above. Lines always
// carry an absolute count rather than a ± delta so stacking rows in one file
// can't produce a surprising cumulative result.
app.post("/api/products/bulk-stock", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can adjust warehouse stock.");
  const rawLines = Array.isArray(req.body?.lines) ? req.body.lines : [];
  if (rawLines.length === 0) return fail(res, 400, "At least one stock line is required.");
  if (rawLines.length > MAX_STOCK_LINES) {
    return fail(res, 400, `A stock update can hold at most ${MAX_STOCK_LINES} lines.`);
  }
  const lines = [];
  for (const [index, line] of rawLines.entries()) {
    const productId = positiveInteger(line?.productId);
    const value = Number(line?.value);
    const reason = String(line?.reason || "").trim().slice(0, 200);
    if (productId === null || productId < 1 || !Number.isInteger(value) || value < 0) {
      return fail(res, 400, rawLines.length === 1
        ? "A valid product and a non-negative whole-number stock count are required."
        : `Line ${index + 1}: choose a product and enter a non-negative whole-number stock count.`);
    }
    lines.push({ productId, value, reason });
  }
  try {
    const actor = actorLabel(req);
    const updatedIds = await withTransaction(async (tx) => {
      const ids = [];
      for (const [index, line] of lines.entries()) {
        const result = await applyStockAdjustment(tx, line.productId, "set", line.value, line.reason, actor);
        if (result.notFound) {
          throw new Error(lines.length === 1 ? "Product not found." : `Line ${index + 1}: product not found.`);
        }
        if (result.invalid) {
          throw new Error(lines.length === 1 ? result.invalid : `Line ${index + 1}: ${result.invalid}`);
        }
        ids.push(line.productId);
      }
      return ids;
    });
    const products = await database.all(
      `SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = ANY(?::int[]) ORDER BY id`,
      [updatedIds],
    );
    res.json({ updatedCount: updatedIds.length, products });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to update warehouse stock.";
    fail(res, /not found/i.test(message) ? 404 : 400, message);
  }
});

app.delete("/api/products/:id", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can delete products.");
  const productId = positiveInteger(req.params.id);
  if (productId === null || productId < 1) return fail(res, 400, "Invalid product id.");
  const force = req.query.force === "true";
  try {
    const product = await database.get("SELECT id FROM products WHERE id = ?", [productId]);
    if (!product) return fail(res, 404, "Product not found.");
    const history = await database.get(
      "SELECT COUNT(*) AS count FROM dsr_items WHERE product_id = ? AND (loaded_stock > 0 OR qty_sold > 0)",
      [productId],
    );
    if (Number(history?.count) > 0 && !force) {
      return fail(res, 409, "Products with route dispatch history cannot be deleted.");
    }
    // Force delete clears every child row that references the product before
    // removing it. Driven off PRODUCT_CHILD_TABLES so a table added later
    // cannot be forgotten here — omitting one makes the delete fail on its
    // foreign key.
    await withTransaction(async (tx) => {
      for (const table of PRODUCT_CHILD_TABLES) {
        await tx.run(`DELETE FROM ${table} WHERE product_id = ?`, [productId]);
      }
      await tx.run("DELETE FROM products WHERE id = ?", [productId]);
    });
    res.status(204).end();
  } catch (error) {
    console.error("Failed to delete product", error);
    fail(res, 500, "Unable to delete product.");
  }
});

app.get("/api/purchases", async (_req, res) => {
  try {
    res.json({ purchases: await database.all(
      `SELECT pu.id, pu.product_id, p.name AS product_name, pu.qty_added,
              pu.supplier_ref, pu.created_at, pu.created_by
         FROM purchases pu JOIN products p ON p.id = pu.product_id
        ORDER BY pu.created_at DESC, pu.id DESC LIMIT 100`,
    ) });
  } catch (error) {
    console.error("Failed to list purchases", error);
    fail(res, 500, "Unable to load purchase logs.");
  }
});

app.get("/api/stock-adjustments", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can view stock adjustment history.");
  try {
    res.json({ adjustments: await database.all(
      `SELECT a.id, a.product_id, p.name AS product_name, a.old_stock,
              a.new_stock, a.delta, a.mode, a.reason, a.created_at, a.created_by
         FROM stock_adjustments a
         LEFT JOIN products p ON p.id = a.product_id
        ORDER BY a.created_at DESC, a.id DESC LIMIT 200`,
    ) });
  } catch (error) {
    console.error("Failed to list stock adjustments", error);
    fail(res, 500, "Unable to load stock adjustment history.");
  }
});

const MAX_PURCHASE_LINES = 50;

// Record an incoming supplier bill. Accepts either a single product (the
// original shape, kept so existing callers keep working) or a `lines` array of
// { productId, qtyAdded, unitPrice? } for a multi-product bill sharing one
// reference. `unitPrice` is optional per line — omit it (or leave the CSV
// cell blank) and that product's price is left exactly as it was; only lines
// that carry a price get repriced, via the same applyProductPriceUpdate used
// by the rate table's "Save rate", so an in-progress route picks up the new
// price the same way it would from either entry point.
//
// The whole bill is applied in ONE transaction: either every line's stock (and
// any price change riding along with it) lands, or none does. Posting a
// five-line bill as five separate requests could leave stock half-applied if
// one failed partway.
//
// One purchases row is written per line, in bill order, so the log mirrors the
// paper bill. A product legitimately appearing on two lines stays two rows.
app.post("/api/inventory/purchase", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can record purchases.");
  const supplierRef = String(req.body?.supplierRef || "").trim();
  if (supplierRef.length > 120) return fail(res, 400, "Supplier or bill reference is too long.");

  const rawLines = Array.isArray(req.body?.lines)
    ? req.body.lines
    : [{ productId: req.body?.productId, qtyAdded: req.body?.qtyAdded, unitPrice: req.body?.unitPrice }];
  if (rawLines.length === 0) return fail(res, 400, "Add at least one product to the bill.");
  if (rawLines.length > MAX_PURCHASE_LINES) {
    return fail(res, 400, `A bill can hold at most ${MAX_PURCHASE_LINES} lines.`);
  }

  const lines = [];
  for (const [index, line] of rawLines.entries()) {
    const productId = positiveInteger(line?.productId);
    const qtyAdded = positiveInteger(line?.qtyAdded);
    if (productId === null || productId < 1 || qtyAdded === null || qtyAdded < 1) {
      return fail(res, 400, rawLines.length === 1
        ? "A product and a positive whole-number quantity are required."
        : `Line ${index + 1}: choose a product and enter a positive whole-number quantity.`);
    }
    // Blank/absent stays null (no price change); anything actually supplied
    // must be a valid positive amount, or the whole request is rejected —
    // same as a bad quantity, rather than silently dropping a typo'd price.
    let unitPrice = null;
    const rawPrice = line?.unitPrice;
    if (rawPrice !== undefined && rawPrice !== null && rawPrice !== "") {
      unitPrice = positiveAmount(rawPrice);
      if (unitPrice === null) {
        return fail(res, 400, rawLines.length === 1
          ? "Unit price must be a positive amount."
          : `Line ${index + 1}: unit price must be a positive amount.`);
      }
    }
    lines.push({ productId, qtyAdded, unitPrice });
  }

  try {
    const actor = actorLabel(req);
    const createdIds = await withTransaction(async (tx) => {
      const ids = [];
      for (const [index, line] of lines.entries()) {
        const product = await tx.get("SELECT id FROM products WHERE id = ?", [line.productId]);
        if (!product) {
          throw new Error(lines.length === 1
            ? "Product not found."
            : `Line ${index + 1}: product not found.`);
        }
        await tx.run(
          "UPDATE products SET warehouse_stock = warehouse_stock + ?, updated_by = ?, updated_at = now() WHERE id = ?",
          [line.qtyAdded, actor, line.productId],
        );
        if (line.unitPrice !== null) {
          await applyProductPriceUpdate(tx, line.productId, line.unitPrice, actor);
        }
        const created = await tx.run(
          "INSERT INTO purchases (product_id, qty_added, supplier_ref, created_by) VALUES (?, ?, ?, ?)",
          [line.productId, line.qtyAdded, supplierRef, actor],
        );
        ids.push(created.id);
      }
      return ids;
    });
    const rows = await database.all(
      `SELECT pu.id, pu.product_id, p.name AS product_name, pu.qty_added,
              pu.supplier_ref, pu.created_at, pu.created_by, p.warehouse_stock
         FROM purchases pu JOIN products p ON p.id = pu.product_id
        WHERE pu.id = ANY(?::int[])
        ORDER BY pu.id`,
      [createdIds],
    );
    // A single-product post keeps returning the bare purchase object it always
    // did; multi-line posts get the full set.
    if (!Array.isArray(req.body?.lines)) return res.status(201).json(rows[0]);
    res.status(201).json({
      purchases: rows,
      lineCount: rows.length,
      totalQty: rows.reduce((sum, row) => sum + Number(row.qty_added), 0),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to record purchase.";
    fail(res, /not found/i.test(message) ? 404 : 400, message);
  }
});

app.delete("/api/purchases/:id", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can delete purchase records.");
  const purchaseId = positiveInteger(req.params.id);
  if (purchaseId === null || purchaseId < 1) return fail(res, 400, "Invalid purchase id.");
  try {
    const purchase = await database.get("SELECT id, product_id, qty_added FROM purchases WHERE id = ?", [purchaseId]);
    if (!purchase) return fail(res, 404, "Purchase record not found.");
    await withTransaction(async (tx) => {
      await tx.run(
        "UPDATE products SET warehouse_stock = GREATEST(0, warehouse_stock - ?), updated_by = ?, updated_at = now() WHERE id = ?",
        [purchase.qty_added, actorLabel(req), purchase.product_id],
      );
      await tx.run("DELETE FROM purchases WHERE id = ?", [purchaseId]);
    });
    res.status(204).end();
  } catch (error) {
    console.error("Failed to delete purchase", error);
    fail(res, 500, "Unable to delete purchase record.");
  }
});

app.get("/api/dsr/active/:buyerId", async (req, res) => {
  const buyerId = positiveInteger(req.params.buyerId);
  if (buyerId === null || buyerId < 1) return fail(res, 400, "Invalid buyer id.");
  try {
    // Read-only: viewing a buyer's page can lazily create their session row
    // (so the UI has something to render), but that isn't a "save" — leave
    // it unattributed rather than crediting whoever merely opened the page.
    const sessionId = await getOrCreateActiveSession(buyerId);
    if (!sessionId) return fail(res, 404, "Buyer profile not found.");
    res.json(await getSessionPayload(sessionId));
  } catch (error) {
    console.error("Failed to load active DSR", error);
    fail(res, 500, "Unable to load the active DSR.");
  }
});

app.get("/api/dsr/:dsrId/dispatches/:productId", async (req, res) => {
  const dsrId = positiveInteger(req.params.dsrId);
  const productId = positiveInteger(req.params.productId);
  if (dsrId === null || productId === null) return fail(res, 400, "A valid DSR and product id are required.");
  try {
    const rows = await database.all(
      `SELECT qty, created_by, created_at FROM dispatches
        WHERE dsr_id = ? AND product_id = ?
        ORDER BY created_at DESC, id DESC`,
      [dsrId, productId],
    );
    res.json({ rows });
  } catch (error) {
    console.error("Failed to load dispatch history", error);
    fail(res, 500, "Unable to load dispatch history.");
  }
});

app.post("/api/dsr/load-in", async (req, res) => {
  const buyerId = positiveInteger(req.body?.buyerId);
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (buyerId === null || buyerId < 1 || items.length === 0) {
    return fail(res, 400, "Buyer and at least one load-in row are required.");
  }
  try {
    const actor = actorLabel(req);
    const sessionId = await getOrCreateActiveSession(buyerId, actor);
    if (!sessionId) return fail(res, 404, "Buyer profile not found.");
    await withTransaction(async (tx) => {
      for (const requestedItem of items) {
        const productId = positiveInteger(requestedItem.productId);
        const additionalLoad = positiveInteger(requestedItem.additionalLoad);
        if (productId === null || additionalLoad === null) {
          throw new Error("Load quantities must be whole numbers.");
        }
        if (additionalLoad === 0) continue;
        const product = await tx.get(
          "SELECT id, warehouse_stock FROM products WHERE id = ?",
          [productId],
        );
        if (!product) throw new Error("One or more products could not be found.");
        if (product.warehouse_stock < additionalLoad) {
          throw new Error(`Not enough warehouse stock for product ${productId}.`);
        }
        const item = await tx.get(
          `SELECT i.id FROM dsr_items i
            JOIN dsr_sessions s ON s.id = i.dsr_id
           WHERE i.dsr_id = ? AND i.product_id = ? AND s.status = 'IN_PROGRESS'`,
          [sessionId, productId],
        );
        if (!item) throw new Error("This DSR item is not available.");
        // Checked again in the update itself: two people dispatching the last
        // packs at the same moment would both have passed the check above.
        const taken = await tx.run(
          "UPDATE products SET warehouse_stock = warehouse_stock - ?, updated_by = ?, updated_at = now() WHERE id = ? AND warehouse_stock >= ?",
          [additionalLoad, actor, productId, additionalLoad],
        );
        if (!taken.changes) throw new Error(`Not enough warehouse stock for product ${productId}.`);
        await tx.run(
          "UPDATE dsr_items SET loaded_stock = loaded_stock + ?, updated_by = ?, updated_at = now() WHERE id = ?",
          [additionalLoad, actor, item.id],
        );
        await tx.run(
          "INSERT INTO dispatches (dsr_id, product_id, qty, created_by) VALUES (?, ?, ?, ?)",
          [sessionId, productId, additionalLoad, actor],
        );
      }
    });
    res.json(await getSessionPayload(sessionId));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to record load-in.";
    fail(res, message.startsWith("Not enough") ? 409 : 400, message);
  }
});

// Admin-only correction: directly set the "total dispatched" figure (opening
// + loaded stock) for one product on a route, e.g. to fix a data-entry
// mistake. Editing total dispatched rather than loaded stock alone lets a
// correction go below the carried-over opening stock — something a
// loaded-stock-only edit can't express, since loaded stock has a floor of 0.
// dsr_items.opening_stock is left untouched; loaded_stock absorbs the
// difference and MAY end up negative, which is fine — it's an internal
// component of the total, not a figure shown as a real "units loaded" count.
// Unlike the normal load-in flow above, this does NOT touch warehouse_stock.
//
// If the new total falls below the closing stock already on record, closing
// stock is brought down together with it — qty_sold (and therefore revenue)
// is left untouched, only the "still on the truck" count shrinks. This is
// what makes the common case work: a fresh item defaults closing_stock to
// the full dispatched amount (nothing sold yet), so correcting an
// over-counted dispatch just needs closing to follow it down, not block it.
// The one case this refuses is a total that would require erasing units
// already recorded as sold — that's a sales/revenue change, out of scope
// for a stock-count correction.
app.post("/api/dsr/load-in/correct", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can edit total dispatched stock directly.");
  const buyerId = positiveInteger(req.body?.buyerId);
  const productId = positiveInteger(req.body?.productId);
  const totalDispatched = positiveInteger(req.body?.totalDispatched);
  if (buyerId === null || productId === null || totalDispatched === null) {
    return fail(res, 400, "Buyer, product, and a whole-number total dispatched are required.");
  }
  try {
    const session = await database.get(
      `SELECT id FROM dsr_sessions
        WHERE buyer_id = ? AND status = 'IN_PROGRESS'
        ORDER BY id DESC LIMIT 1`,
      [buyerId],
    );
    if (!session) return fail(res, 404, "No active route for this buyer.");
    const item = await database.get(
      "SELECT id, opening_stock, closing_stock, qty_sold, unit_price FROM dsr_items WHERE dsr_id = ? AND product_id = ?",
      [session.id, productId],
    );
    if (!item) return fail(res, 404, "This route item could not be found.");
    if (totalDispatched < item.qty_sold) {
      return fail(res, 409, "Total dispatched cannot be less than the quantity already recorded as sold for this route.");
    }
    const actor = actorLabel(req);
    const loadedStock = totalDispatched - item.opening_stock;
    if (totalDispatched < item.closing_stock) {
      const closingStock = totalDispatched - item.qty_sold;
      const lineTotal = roundMoney(item.qty_sold * item.unit_price);
      await database.run(
        "UPDATE dsr_items SET loaded_stock = ?, closing_stock = ?, line_total = ?, updated_by = ?, updated_at = now() WHERE id = ?",
        [loadedStock, closingStock, lineTotal, actor, item.id],
      );
    } else {
      await database.run(
        "UPDATE dsr_items SET loaded_stock = ?, updated_by = ?, updated_at = now() WHERE id = ?",
        [loadedStock, actor, item.id],
      );
    }
    res.json(await getSessionPayload(session.id));
  } catch (error) {
    console.error("Failed to correct total dispatched", error);
    fail(res, 500, "Unable to update total dispatched.");
  }
});

// ---------------------------------------------------------------------------
// Empty packets: a separate "empty pack types" list (not linked to
// `products`), with effective-dated rates. See db/schema.sql for the table
// shapes and the design notes above empty_pack_types there.
// ---------------------------------------------------------------------------

app.use("/api/empty-packs", async (_req, res, next) => {
  try {
    await ensureRateSheet();
    next();
  } catch (error) {
    console.error("Failed to prepare empty pack switches", error);
    fail(res, 500, "Unable to load the empty pack scheme.");
  }
});

// For each product, the latest rate row with valid_from <= asOfDate (if any).
// A product with no rate row yet on or before that date is omitted entirely; one
// whose latest rate is 0 is included (callers filter that out when it means
// "stopped accepting", but the Admin scheme view wants to see it).
async function emptyPackRatesAsOf(asOfDate) {
  await ensureEmptyPackSkus();
  await syncSkuTypes();
  return database.all(
    `SELECT t.id, p.name, t.enabled, r.rate, r.valid_from
       FROM empty_pack_types t
       JOIN products p ON p.id = t.product_id
       JOIN LATERAL (
         SELECT rate, valid_from FROM empty_pack_rates
          WHERE type_id = t.id AND valid_from <= ?
          ORDER BY valid_from DESC LIMIT 1
       ) r ON true
      ORDER BY p.id`,
    [asOfDate],
  );
}

async function buildEmptyPackSchemePayload() {
  await ensureEmptyPackSkus();
  await syncSkuTypes();
  const types = await database.all(
    `SELECT t.id, p.name, t.enabled FROM empty_pack_types t
       JOIN products p ON p.id = t.product_id ORDER BY p.id`,
  );
  const rateRows = await database.all(
    "SELECT type_id, rate, valid_from FROM empty_pack_rates ORDER BY type_id, valid_from",
  );
  const historyByType = new Map();
  for (const row of rateRows) {
    if (!historyByType.has(row.type_id)) historyByType.set(row.type_id, []);
    historyByType.get(row.type_id).push({ rate: Number(row.rate), valid_from: row.valid_from });
  }
  const currentRows = await emptyPackRatesAsOf(today());
  const currentByType = new Map(currentRows.map((r) => [Number(r.id), Number(r.rate)]));
  // Names that are not products but have packets collected under them. Admin
  // maps them once and approves, and the list is not shown again.
  const approved = await database.get("SELECT value FROM app_settings WHERE key = 'empty_pack_old_approved'");
  const oldNames = approved ? [] : await database.all(
    `SELECT t.id, t.name, t.moved_to, SUM(ei.qty)::int AS packets
       FROM empty_pack_types t JOIN empty_pack_items ei ON ei.type_id = t.id
      WHERE t.product_id IS NULL
      GROUP BY t.id, t.name, t.moved_to, t.sort_order ORDER BY t.sort_order, t.name`,
  );
  return {
    types: types.map((t) => ({
      id: t.id,
      name: t.name,
      enabled: t.enabled,
      currentRate: currentByType.has(Number(t.id)) ? currentByType.get(Number(t.id)) : null,
      history: historyByType.get(t.id) || [],
    })),
    oldNames,
  };
}

// Packet lines as reports name them: an old family name moved to a product is
// reported under that product.
const PACK_ITEM_SELECT = `SELECT ei.payment_id, COALESCE(m.id, t.id) AS type_id,
       COALESCE(p.name, m.name, t.name) AS type_name, p.id AS product_id, ei.qty, ei.rate, ei.amount
  FROM empty_pack_items ei
  JOIN empty_pack_types t ON t.id = ei.type_id
  LEFT JOIN empty_pack_types m ON m.id = t.moved_to
  LEFT JOIN products p ON p.id = COALESCE(m.product_id, t.product_id)`;

// Shared by the JSON and CSV empty-packs summary routes. `unitemised` covers
// pre-feature / fallback lump-sum EMPTY_PACKETS payments that have no
// empty_pack_items lines, so the reported value still reconciles with the
// Payments & balances total for the same range.
async function buildEmptyPacksReport(from, to, profileId) {
  await ensureEmptyPackSkus();
  const paymentRows = await database.all(
    `SELECT p.id, p.dsr_id, p.amount, pr.id AS buyer_id, pr.name AS buyer_name
       FROM payments p
       JOIN dsr_sessions s  ON s.id  = p.dsr_id
       JOIN profiles     pr ON pr.id = s.buyer_id
      WHERE p.method = 'EMPTY_PACKETS'
        AND (p.paid_at AT TIME ZONE 'Asia/Kolkata')::date >= ?::date
        AND (p.paid_at AT TIME ZONE 'Asia/Kolkata')::date <= ?::date
        AND (?::int IS NULL OR s.buyer_id = ?)`,
    [from, to, profileId, profileId],
  );

  const paymentIds = paymentRows.map((p) => p.id);
  const itemRows = paymentIds.length
    ? await database.all(`${PACK_ITEM_SELECT} WHERE ei.payment_id = ANY(?::int[]) ORDER BY type_name`, [paymentIds])
    : [];

  const itemizedPaymentIds = new Set(itemRows.map((i) => i.payment_id));
  const unitemised = roundMoney(
    paymentRows
      .filter((p) => !itemizedPaymentIds.has(p.id))
      .reduce((sum, p) => sum + Number(p.amount), 0),
  );

  const byTypeMap = new Map();
  for (const item of itemRows) {
    if (!byTypeMap.has(item.type_id)) {
      byTypeMap.set(item.type_id, {
        type_id: item.type_id,
        type: item.type_name,
        productId: item.product_id,
        packets: 0,
        value: 0,
        minRate: Number(item.rate),
        maxRate: Number(item.rate),
      });
    }
    const entry = byTypeMap.get(item.type_id);
    entry.packets += Number(item.qty);
    entry.value = roundMoney(entry.value + Number(item.amount));
    entry.minRate = Math.min(entry.minRate, Number(item.rate));
    entry.maxRate = Math.max(entry.maxRate, Number(item.rate));
  }
  // Product id order; old names with no product go last.
  const byType = [...byTypeMap.values()].sort((a, b) =>
    (a.productId ?? Infinity) - (b.productId ?? Infinity) || a.type.localeCompare(b.type));
  const types = byType.map((t) => ({ id: t.type_id, name: t.type }));

  const paymentById = new Map(paymentRows.map((p) => [p.id, p]));
  const buyerMap = new Map();
  for (const payment of paymentRows) {
    if (!itemizedPaymentIds.has(payment.id)) continue;
    if (!buyerMap.has(payment.buyer_id)) {
      buyerMap.set(payment.buyer_id, {
        buyer_id: payment.buyer_id,
        buyer_name: payment.buyer_name,
        byType: new Map(),
        value: 0,
      });
    }
  }
  for (const item of itemRows) {
    const payment = paymentById.get(item.payment_id);
    if (!payment) continue;
    const buyer = buyerMap.get(payment.buyer_id);
    buyer.value = roundMoney(buyer.value + Number(item.amount));
    buyer.byType.set(item.type_id, (buyer.byType.get(item.type_id) || 0) + Number(item.qty));
  }
  const matrix = [...buyerMap.values()]
    .map((b) => ({
      buyer_id: b.buyer_id,
      buyer_name: b.buyer_name,
      packets: types.map((t) => b.byType.get(t.id) || 0),
      value: b.value,
    }))
    .sort((a, b) => b.value - a.value || a.buyer_id - b.buyer_id);

  const totalPackets = byType.reduce((sum, t) => sum + t.packets, 0);
  const totalValue = roundMoney(byType.reduce((sum, t) => sum + t.value, 0) + unitemised);

  return {
    filters: { from, to, profileId },
    totals: {
      packets: totalPackets,
      value: totalValue,
      types: byType.length,
      buyers: buyerMap.size,
    },
    byType,
    types,
    matrix,
    unitemised,
  };
}

function buildEmptyPacksCsv(data) {
  const q = (value) => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const lines = [];
  lines.push([q("Empty Packets Summary")].join(","));
  lines.push([q("Period"), q(`${data.filters.from} to ${data.filters.to}`)].join(","));
  lines.push("");
  lines.push([q("TOTALS")].join(","));
  lines.push([q("Packets"), q("Value"), q("Products"), q("Buyers")].join(","));
  lines.push([q(data.totals.packets), q(data.totals.value), q(data.totals.types), q(data.totals.buyers)].join(","));
  lines.push("");
  lines.push([q("PRODUCT-WISE")].join(","));
  lines.push([q("Product"), q("Packets"), q("Share %"), q("Rate used"), q("Value")].join(","));
  for (const row of data.byType) {
    const share = data.totals.packets > 0 ? roundMoney((row.packets / data.totals.packets) * 100) : 0;
    const rateUsed = row.minRate === row.maxRate ? row.minRate.toFixed(2) : `${row.minRate.toFixed(2)}-${row.maxRate.toFixed(2)}`;
    lines.push([q(row.type), q(row.packets), q(share), q(rateUsed), q(row.value)].join(","));
  }
  const itemisedValue = roundMoney(data.totals.value - data.unitemised);
  lines.push([q("Total"), q(data.totals.packets), q(100), q(""), q(itemisedValue)].join(","));
  if (data.unitemised > 0) {
    lines.push([q("Not itemised (earlier lump-sum entries)"), q(""), q(""), q(""), q(data.unitemised)].join(","));
  }
  lines.push("");
  lines.push([q("BUYER x PRODUCT MATRIX")].join(","));
  lines.push([q("Buyer"), ...data.types.map((t) => q(t.name)), q("Total Value")].join(","));
  for (const row of data.matrix) {
    lines.push([q(row.buyer_name), ...row.packets.map((p) => q(p)), q(row.value)].join(","));
  }
  return lines.join("\n");
}

app.get("/api/empty-packs/rates", async (_req, res) => {
  try {
    const rows = await emptyPackRatesAsOf(today());
    res.json({
      types: rows
        .filter((r) => r.enabled && Number(r.rate) > 0)
        .map((r) => ({ id: r.id, name: r.name, grp: r.grp, rate: Number(r.rate) })),
    });
  } catch (error) {
    console.error("Failed to load empty pack rates", error);
    fail(res, 500, "Unable to load empty pack rates.");
  }
});

app.get("/api/empty-packs/scheme", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can view the empty pack scheme.");
  try {
    res.json(await buildEmptyPackSchemePayload());
  } catch (error) {
    console.error("Failed to load empty pack scheme", error);
    fail(res, 500, "Unable to load the empty pack scheme.");
  }
});

app.post("/api/empty-packs/scheme", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can update the empty pack scheme.");
  const validFrom = String(req.body?.validFrom || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(validFrom)) {
    return fail(res, 400, "A valid effective date (YYYY-MM-DD) is required.");
  }
  const rawRates = Array.isArray(req.body?.rates) ? req.body.rates : [];
  if (!rawRates.length) return fail(res, 400, "At least one rate is required.");
  const entries = [];
  for (const entry of rawRates) {
    const typeId = positiveInteger(entry?.typeId);
    const rate = Number(entry?.rate);
    if (typeId === null || typeId < 1 || !Number.isFinite(rate) || rate < 0) {
      return fail(res, 400, "Each rate must reference a valid product type with a non-negative number.");
    }
    entries.push({ typeId, rate: roundMoney(rate) });
  }
  try {
    const actor = actorLabel(req);
    await withTransaction(async (tx) => {
      for (const entry of entries) {
        const type = await tx.get("SELECT id FROM empty_pack_types WHERE id = ?", [entry.typeId]);
        if (!type) throw new Error("One or more product types could not be found.");
        await tx.run(
          `INSERT INTO empty_pack_rates (type_id, rate, valid_from, created_by)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (type_id, valid_from) DO UPDATE SET rate = EXCLUDED.rate, created_by = EXCLUDED.created_by`,
          [entry.typeId, entry.rate, validFrom, actor],
        );
      }
    });
    res.json(await buildEmptyPackSchemePayload());
  } catch (error) {
    console.error("Failed to update empty pack scheme", error);
    fail(res, 500, error instanceof Error ? error.message : "Unable to update the empty pack scheme.");
  }
});

// Switch a product's empty pack scheme on or off. Off only hides it from new
// collections; its rates, scheduled rates and past records are untouched.
app.patch("/api/empty-packs/types/:id", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can switch the scheme.");
  const typeId = positiveInteger(req.params.id);
  if (typeId === null || typeId < 1) return fail(res, 400, "Invalid product id.");
  if (typeof req.body?.enabled !== "boolean") return fail(res, 400, "Choose on or off.");
  try {
    if (req.body.enabled) {
      const priced = await database.get("SELECT 1 FROM empty_pack_rates WHERE type_id = ? AND rate > 0", [typeId]);
      if (!priced) return fail(res, 400, "Enter a rate for this product first.");
    }
    const updated = await database.run("UPDATE empty_pack_types SET enabled = ? WHERE id = ? AND product_id IS NOT NULL", [req.body.enabled, typeId]);
    if (!updated.changes) return fail(res, 404, "Product not found.");
    res.json(await buildEmptyPackSchemePayload());
  } catch (error) {
    console.error("Failed to switch empty pack scheme", error);
    fail(res, 500, "Unable to switch the scheme.");
  }
});

app.post("/api/empty-packs/old-approve", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can approve old entries.");
  try {
    await database.all(
      "INSERT INTO app_settings (key, value) VALUES ('empty_pack_old_approved', ?) ON CONFLICT (key) DO NOTHING RETURNING key",
      [actorLabel(req)],
    );
    res.json(await buildEmptyPackSchemePayload());
  } catch (error) {
    console.error("Failed to approve old empty pack entries", error);
    fail(res, 500, "Unable to approve the old entries.");
  }
});

// Say which product an old name's past packets are reported under. Nothing
// recorded is changed, so it can be moved again or cleared.
app.patch("/api/empty-packs/types/:id/move", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can move old entries.");
  const oldId = positiveInteger(req.params.id);
  const targetId = req.body?.typeId ? positiveInteger(req.body.typeId) : null;
  if (!oldId) return fail(res, 400, "Invalid old name.");
  try {
    const moved = await withTransaction(async (tx) => {
      const old = await tx.get("SELECT id FROM empty_pack_types WHERE id = ? AND product_id IS NULL FOR UPDATE", [oldId]);
      const target = targetId && await tx.get("SELECT id FROM empty_pack_types WHERE id = ? AND product_id IS NOT NULL", [targetId]);
      if (!old || (targetId && !target)) return false;
      if (target && !(await tx.get("SELECT 1 FROM empty_pack_rates WHERE type_id = ?", [targetId]))) {
        await copyRates(tx, oldId, targetId);
      }
      await tx.all("UPDATE empty_pack_types SET moved_to = ? WHERE id = ?", [targetId, oldId]);
      return true;
    });
    if (!moved) return fail(res, 404, "Product or old name not found.");
    res.json(await buildEmptyPackSchemePayload());
  } catch (error) {
    console.error("Failed to move old empty pack entries", error);
    fail(res, 500, "Unable to move the old entries.");
  }
});

app.use("/api/commissions", commissionRouter({ prepare: ensureRateSheet, isAdmin, actorLabel }));

app.post("/api/payments", async (req, res) => {
  const dsrId = positiveInteger(req.body?.dsrId);
  const method = String(req.body?.method || "").trim();
  const labelInfo = String(req.body?.labelInfo || "").trim();
  const rawEmptyPacks = Array.isArray(req.body?.emptyPacks) ? req.body.emptyPacks : null;
  const emptyPacks = method === "EMPTY_PACKETS" && rawEmptyPacks && rawEmptyPacks.length > 0 ? rawEmptyPacks : null;

  if (dsrId === null || dsrId < 1 || !method) {
    return fail(res, 400, "A payment method is required.");
  }

  // These carry a worked-out amount, so a typed one is never accepted.
  if (COMMISSION_METHODS.includes(method)) {
    return fail(res, 400, "Enter commission and discount by product and packets.");
  }

  if (method === "EMPTY_PACKETS" && !emptyPacks) {
    return fail(res, 400, "Enter empty packets by product.");
  }

  // Itemized empty-packets path: packets x current rate, computed and
  // verified server-side. Any client-sent `amount` is ignored entirely here.
  if (emptyPacks) {
    if (emptyPacks.length > 30) {
      return fail(res, 400, "Too many packet lines on one payment (max 30).");
    }
    const seenTypes = new Set();
    const lines = [];
    for (const entry of emptyPacks) {
      const typeId = positiveInteger(entry?.typeId);
      const qty = positiveInteger(entry?.qty);
      if (typeId === null || typeId < 1 || qty === null || qty < 1) {
        return fail(res, 400, "Each packet line needs a valid product and a whole-number quantity of at least 1.");
      }
      if (seenTypes.has(typeId)) return fail(res, 400, "The same product cannot appear twice in one payment.");
      seenTypes.add(typeId);
      lines.push({ typeId, qty });
    }
    try {
      const rateRows = await emptyPackRatesAsOf(today());
      const rateByType = new Map(rateRows.map((r) => [Number(r.id), r]));
      let amount = 0;
      const resolved = [];
      for (const line of lines) {
        const info = rateByType.get(line.typeId);
        if (!info || !info.enabled || Number(info.rate) <= 0) {
          return fail(res, 400, "One or more selected products has no active rate today.");
        }
        const lineAmount = roundMoney(line.qty * Number(info.rate));
        amount = roundMoney(amount + lineAmount);
        resolved.push({ typeId: line.typeId, name: info.name, qty: line.qty, rate: Number(info.rate), amount: lineAmount });
      }
      if (!(amount > 0)) return fail(res, 400, "Enter at least one packet quantity greater than zero.");
      const productList = resolved.map((l) => `${l.name} x${l.qty}`).join(", ");
      const finalLabel = [labelInfo, productList].filter(Boolean).join(" · ");
      const actor = actorLabel(req);

      const outcome = await withTransaction(async (tx) => {
        const session = await tx.get("SELECT id, status FROM dsr_sessions WHERE id = ?", [dsrId]);
        if (!session) throw new Error("DSR session not found.");
        if (session.status !== "IN_PROGRESS") throw new Error("Settled DSRs are locked.");
        // paid_at is set here with the literal SQL now(), never from req.body.
        const created = await tx.run(
          `INSERT INTO payments (dsr_id, method, label_info, amount, created_by, paid_at)
           VALUES (?, ?, ?, ?, ?, now())`,
          [dsrId, method, finalLabel, amount, actor],
        );
        for (const line of resolved) {
          await tx.run(
            `INSERT INTO empty_pack_items (payment_id, type_id, qty, rate, amount) VALUES (?, ?, ?, ?, ?)`,
            [created.id, line.typeId, line.qty, line.rate, line.amount],
          );
        }
        const payment = await tx.get(
          `SELECT id, dsr_id, method, label_info, amount, created_at, created_by, paid_at
             FROM payments WHERE id = ?`,
          [created.id],
        );
        const items = await tx.all(
          `SELECT ei.id, ei.type_id, t.name AS type_name, ei.qty, ei.rate, ei.amount
             FROM empty_pack_items ei JOIN empty_pack_types t ON t.id = ei.type_id
            WHERE ei.payment_id = ? ORDER BY ei.id`,
          [created.id],
        );
        return { payment, items };
      });
      return res.status(201).json({ ...outcome.payment, items: outcome.items });
    } catch (error) {
      if (error.message === "DSR session not found.") return fail(res, 404, error.message);
      if (error.message === "Settled DSRs are locked.") return fail(res, 409, error.message);
      console.error("Failed to add empty packets payment", error);
      return fail(res, 500, "Unable to record payment.");
    }
  }

  // Typed-amount path, for every method except empty packets and commissions.
  const amount = positiveAmount(req.body?.amount);
  if (amount === null) {
    return fail(res, 400, "A payment method and a positive amount are required.");
  }
  try {
    const session = await database.get(
      "SELECT id, status FROM dsr_sessions WHERE id = ?",
      [dsrId],
    );
    if (!session) return fail(res, 404, "DSR session not found.");
    if (session.status !== "IN_PROGRESS") return fail(res, 409, "Settled DSRs are locked.");
    // paid_at is set here with the literal SQL now(), never from req.body —
    // there is no code path that reads a client-supplied paid_at value.
    const created = await database.run(
      `INSERT INTO payments (dsr_id, method, label_info, amount, created_by, paid_at)
       VALUES (?, ?, ?, ?, ?, now())`,
      [dsrId, method, labelInfo, amount, actorLabel(req)],
    );
    const payment = await database.get(
      `SELECT id, dsr_id, method, label_info, amount, created_at, created_by, paid_at
         FROM payments WHERE id = ?`,
      [created.id],
    );
    res.status(201).json(payment);
  } catch (error) {
    console.error("Failed to add payment", error);
    fail(res, 500, "Unable to record payment.");
  }
});

app.delete("/api/payments/:id", async (req, res) => {
  // Gated on the verified session cookie. This previously trusted the
  // client-supplied x-user-role header, which any signed-in user could set
  // themselves to delete payment records.
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can delete payments.");
  const paymentId = positiveInteger(req.params.id);
  if (paymentId === null || paymentId < 1) return fail(res, 400, "Invalid payment id.");
  try {
    const payment = await database.get(
      `SELECT p.id, s.status FROM payments p
       JOIN dsr_sessions s ON s.id = p.dsr_id WHERE p.id = ?`,
      [paymentId],
    );
    if (!payment) return fail(res, 404, "Payment not found.");
    if (payment.status !== "IN_PROGRESS") return fail(res, 409, "Settled DSRs are locked.");
    await database.run("DELETE FROM payments WHERE id = ?", [paymentId]);
    res.status(204).end();
  } catch (error) {
    console.error("Failed to delete payment", error);
    fail(res, 500, "Unable to delete payment.");
  }
});

// Stage 1 of settlement: save closing stock + compute line totals; stays IN_PROGRESS.
app.post("/api/dsr/close", async (req, res) => {
  const dsrId = positiveInteger(req.body?.dsrId);
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (dsrId === null || dsrId < 1 || items.length === 0) {
    return fail(res, 400, "A DSR and closing stock rows are required.");
  }
  try {
    const session = await database.get(
      "SELECT id, prev_balance, status FROM dsr_sessions WHERE id = ?",
      [dsrId],
    );
    if (!session) return fail(res, 404, "DSR session not found.");
    if (session.status !== "IN_PROGRESS") return fail(res, 409, "This DSR is already settled.");
    const storedItems = await database.all(
      "SELECT id, product_id, opening_stock, loaded_stock, unit_price FROM dsr_items WHERE dsr_id = ?",
      [dsrId],
    );
    const closingByProduct = new Map();
    for (const row of items) {
      const productId = positiveInteger(row.productId);
      const closingStock = positiveInteger(row.closingStock);
      if (productId === null || closingStock === null) {
        throw new Error("Closing stock must be a whole number.");
      }
      closingByProduct.set(productId, closingStock);
    }
    if (closingByProduct.size !== storedItems.length) {
      throw new Error("Closing stock is required for every product.");
    }
    const actor = actorLabel(req);
    await withTransaction(async (tx) => {
      let totalSales = 0;
      for (const item of storedItems) {
        const closingStock = closingByProduct.get(item.product_id);
        const dispatched = item.opening_stock + item.loaded_stock;
        if (closingStock > dispatched) {
          throw new Error("Closing stock cannot exceed total dispatched stock.");
        }
        const qtySold = dispatched - closingStock;
        const lineTotal = roundMoney(qtySold * item.unit_price);
        totalSales += lineTotal;
        await tx.run(
          "UPDATE dsr_items SET closing_stock = ?, qty_sold = ?, line_total = ?, updated_by = ?, updated_at = now() WHERE id = ?",
          [closingStock, qtySold, lineTotal, actor, item.id],
        );
      }
      totalSales = roundMoney(totalSales);
      await tx.run(
        "UPDATE dsr_sessions SET total_sales = ?, updated_by = ?, updated_at = now() WHERE id = ?",
        [totalSales, actor, dsrId],
      );
    });
    res.json(await getSessionPayload(dsrId));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to save closing stock.";
    fail(res, message.includes("exceed") ? 409 : 400, message);
  }
});

// Stage 2 of settlement: finalise — uses already-saved closing data, locks status, updates ledger.
app.post("/api/dsr/settle", async (req, res) => {
  const dsrId = positiveInteger(req.body?.dsrId);
  if (dsrId === null || dsrId < 1) {
    return fail(res, 400, "A DSR session id is required.");
  }
  try {
    const session = await database.get(
      "SELECT id, prev_balance, total_sales, status FROM dsr_sessions WHERE id = ?",
      [dsrId],
    );
    if (!session) return fail(res, 404, "DSR session not found.");
    if (session.status !== "IN_PROGRESS") return fail(res, 409, "This DSR is already settled.");
    const actor = actorLabel(req);
    await withTransaction(async (tx) => {
      // Payments are totalled with the route locked, so a discount approved at
      // the same moment is either counted here or applied after settling.
      await tx.get("SELECT id FROM dsr_sessions WHERE id = ? FOR UPDATE", [dsrId]);
      const paymentTotals = await tx.get(
        "SELECT COALESCE(SUM(amount), 0) AS total_payments FROM payments WHERE dsr_id = ?",
        [dsrId],
      );
      const totalPayments = roundMoney(paymentTotals.total_payments);
      const updatedBalance = roundMoney(session.prev_balance + session.total_sales - totalPayments);
      // Stamp the route with today's date at settle time, not whenever it was first
      // opened — a route can sit IN_PROGRESS across several real days (load-in and
      // payments trickling in) before it's actually settled, and the settlement
      // should be dated to when it was finalised, since that's what settlement
      // history and daily reports filter and group by.
      await tx.run(
        `UPDATE dsr_sessions
            SET date = ?, total_payments = ?, updated_balance = ?, status = 'SETTLED',
                updated_by = ?, updated_at = now()
          WHERE id = ?`,
        [today(), totalPayments, updatedBalance, actor, dsrId],
      );
      await tx.run(
        "UPDATE profiles SET current_balance = ?, updated_by = ?, updated_at = now() WHERE id = (SELECT buyer_id FROM dsr_sessions WHERE id = ?)",
        [updatedBalance, actor, dsrId],
      );
    });
    res.json(await getSessionPayload(dsrId));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to settle DSR.";
    fail(res, 400, message);
  }
});

// Admin-only: unlock a settled route so its closing stock / sales can be
// re-entered through the normal close + settle flow. Only the buyer's most
// recently settled route is eligible, and only if no real work has happened
// on whatever route came after it — otherwise that later route's own opening
// stock and figures depend on numbers this reopen would be changing.
// Never touches warehouse_stock: load-in already moved that stock out of the
// warehouse when it happened, and reopening doesn't undo the load-in itself.
// If a fully-untouched next route already exists (auto-created by simply
// opening the buyer's page), it's deleted rather than patched — it carries no
// real data, and letting the normal flow recreate it later (from the
// corrected closing stock, once this route is re-settled) is far simpler and
// safer than trying to reconcile two routes.
app.post("/api/dsr/reopen", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can reopen a settled route.");
  const dsrId = positiveInteger(req.body?.dsrId);
  if (dsrId === null || dsrId < 1) {
    return fail(res, 400, "A DSR session id is required.");
  }
  try {
    const session = await database.get(
      "SELECT id, buyer_id, status FROM dsr_sessions WHERE id = ?",
      [dsrId],
    );
    if (!session) return fail(res, 404, "DSR session not found.");
    if (session.status !== "SETTLED") return fail(res, 409, "This route is not settled.");

    const latestSettled = await database.get(
      `SELECT id FROM dsr_sessions
        WHERE buyer_id = ? AND status = 'SETTLED'
        ORDER BY id DESC LIMIT 1`,
      [session.buyer_id],
    );
    if (!latestSettled || latestSettled.id !== dsrId) {
      return fail(res, 409, "Only the buyer's most recently settled route can be reopened.");
    }

    const nextSession = await database.get(
      `SELECT id, date FROM dsr_sessions WHERE buyer_id = ? AND id > ? ORDER BY id ASC LIMIT 1`,
      [session.buyer_id, dsrId],
    );
    if (nextSession) {
      const nextItems = await database.all(
        "SELECT loaded_stock, qty_sold, opening_stock, closing_stock FROM dsr_items WHERE dsr_id = ?",
        [nextSession.id],
      );
      const paymentCount = await database.get(
        "SELECT COUNT(*)::int AS count FROM payments WHERE dsr_id = ?",
        [nextSession.id],
      );
      await ensureCommissions();
      const waitingCount = await database.get(
        "SELECT COUNT(*)::int AS count FROM commission_entries WHERE dsr_id = ? AND status = 'WAITING'",
        [nextSession.id],
      );
      const untouched = paymentCount.count === 0 && waitingCount.count === 0 && nextItems.every(
        (item) => Number(item.loaded_stock) === 0
          && Number(item.qty_sold) === 0
          && Number(item.closing_stock) === Number(item.opening_stock),
      );
      if (!untouched) {
        return fail(
          res,
          409,
          `The route after this one (${nextSession.date}) already has load-in, closing, or payment activity. Fix that route first before reopening this one.`,
        );
      }
    }

    await withTransaction(async (tx) => {
      if (nextSession) {
        await tx.run("DELETE FROM dsr_sessions WHERE id = ?", [nextSession.id]);
      }
      await tx.run(
        "UPDATE dsr_sessions SET status = 'IN_PROGRESS', updated_by = ?, updated_at = now() WHERE id = ?",
        [actorLabel(req), dsrId],
      );
    });
    res.json(await getSessionPayload(dsrId));
  } catch (error) {
    console.error("Failed to reopen DSR", error);
    fail(res, 500, "Unable to reopen this route.");
  }
});

// Return all closing stock from a session back to warehouse inventory.
app.post("/api/dsr/return-stock", async (req, res) => {
  const dsrId = positiveInteger(req.body?.dsrId);
  if (!dsrId) return fail(res, 400, "A DSR session id is required.");
  try {
    const session = await database.get(
      "SELECT id, status FROM dsr_sessions WHERE id = ?",
      [dsrId],
    );
    if (!session) return fail(res, 404, "DSR session not found.");
    if (session.status !== "SETTLED") return fail(res, 409, "Only settled sessions can have stock returned.");

    const items = await database.all(
      "SELECT id, product_id, closing_stock FROM dsr_items WHERE dsr_id = ? AND closing_stock > 0",
      [dsrId],
    );
    if (!items.length) return res.json({ returned: [], message: "No stock to return." });

    const actor = actorLabel(req);
    await withTransaction(async (tx) => {
      for (const item of items) {
        await tx.run(
          "UPDATE products SET warehouse_stock = warehouse_stock + ?, updated_by = ?, updated_at = now() WHERE id = ?",
          [item.closing_stock, actor, item.product_id],
        );
        await tx.run(
          "UPDATE dsr_items SET closing_stock = 0, updated_by = ?, updated_at = now() WHERE id = ?",
          [actor, item.id],
        );
        await tx.run(
          "INSERT INTO stock_returns (dsr_id, product_id, qty_returned, created_by) VALUES (?, ?, ?, ?)",
          [dsrId, item.product_id, item.closing_stock, actor],
        );
      }
    });

    res.json({
      returned: items.map((i) => ({ product_id: i.product_id, qty: i.closing_stock })),
      message: `${items.length} product(s) returned to warehouse.`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to return stock.";
    fail(res, 500, message);
  }
});

// ---------------------------------------------------------------------------
// Full database backup. Admin-only. Dumps every application table into a single
// JSON file the browser downloads. Table order is parent-before-child so the
// file can be replayed with inserts in this same sequence without tripping a
// foreign key. Names come from the constant list or the database's own catalogue,
// never from user input, because they are interpolated straight into the SELECT.
// ---------------------------------------------------------------------------
const BACKUP_TABLES = [
  "profiles",
  "products",
  "dsr_sessions",
  "dsr_items",
  "payments",
  "empty_pack_types",
  "empty_pack_rates",
  "empty_pack_items",
  "purchases",
  "stock_returns",
  "stock_adjustments",
  "balance_adjustments",
  "commission_rates",
  "commission_entries",
  "dispatches",
  "app_settings",
  "portal_accounts",
  "portal_team_buyers",
  "salary_statements",
];

// The tables to back up: the list above in its order, then any table added to
// the app later and not listed yet, so a new one is never silently left out.
async function backupTables() {
  const rows = await database.all(
    `SELECT c.relname AS name,
            (SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY array_position(i.indkey::int[], a.attnum::int))
               FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
              WHERE i.indrelid = c.oid AND i.indisprimary) AS key
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY c.relname`,
  );
  // Sign-in tries are not business data.
  const found = new Map(rows.filter((r) => r.name !== "login_attempts").map((r) => [r.name, r.key]));
  const names = [...BACKUP_TABLES.filter((t) => found.has(t)), ...[...found.keys()].filter((t) => !BACKUP_TABLES.includes(t))];
  return names.map((name) => ({ name, key: found.get(name) }));
}

app.get("/api/backup", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can download a database backup.");
  try {
    await ensureCommissions();
    await ensureEmptyPackSkus();
    const tables = {};
    const rowCounts = {};
    const list = await backupTables();
    for (const { name: table, key } of list) {
      const rows = await database.all(`SELECT * FROM "${table}"${key ? ` ORDER BY ${key}` : ""}`);
      tables[table] = rows;
      rowCounts[table] = rows.length;
    }
    const backup = {
      format: "dsr-backup",
      version: 1,
      generated_at: new Date().toISOString(),
      table_order: list.map((t) => t.name),
      row_counts: rowCounts,
      tables,
    };
    // Local calendar-time stamp so the filename matches the operator's day.
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp =
      `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
      `-${pad(now.getHours())}${pad(now.getMinutes())}`;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="dsr-backup-${stamp}.json"`);
    // Packed for the trip (the browser unpacks it): Vercel refuses replies over
    // about 4.5 MB, which the plain text would reach as routes add up.
    const body = JSON.stringify(backup);
    if (req.acceptsEncodings("gzip")) {
      res.setHeader("Content-Encoding", "gzip");
      res.send(gzipSync(body));
    } else res.send(body);
  } catch (error) {
    console.error("Failed to create database backup", error);
    fail(res, 500, "Unable to create the database backup.");
  }
});

app.get("/api/reports/csv", async (_req, res) => {
  try {
    const startOfMonth = `${today().slice(0, 7)}-01`;
    const rows = await database.all(
      `SELECT s.id, s.date, p.name AS buyer_name, s.prev_balance,
              s.total_sales, s.total_payments, s.updated_balance, s.status,
              s.created_by, s.updated_by
         FROM dsr_sessions s JOIN profiles p ON p.id = s.buyer_id
        WHERE s.date >= ? ORDER BY s.date DESC, s.id DESC`,
      [startOfMonth],
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="dsr-mtd-report.csv"');
     res.write("DSR ID,Date,Buyer,Previous Balance,Total Sales,Payments Received,Updated Ledger Balance,Status,Entered By,Updated By\n");
     const money = (value) => `₹${roundMoney(value).toFixed(2)}`;
    for (const row of rows) {
      const values = [
        row.id,
        row.date,
        row.buyer_name,
         money(row.prev_balance),
         money(row.total_sales),
         money(row.total_payments),
         money(row.updated_balance),
        row.status,
        row.created_by || "Unknown",
        row.updated_by || "",
      ].map((value) => `"${String(value ?? "").replaceAll('"', '""')}"`);
      res.write(`${values.join(",")}\n`);
    }
    res.end();
  } catch (error) {
    console.error("Failed to create CSV report", error);
    fail(res, 500, "Unable to create the CSV report.");
  }
});

app.get("/api/today", async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, "Only Admin can see this.");
  try {
    res.json(await buildToday());
  } catch (error) {
    console.error("Failed to build the to-do list", error);
    fail(res, 500, "Unable to load the to-do list.");
  }
});

app.get("/api/reports/inventory", async (req, res) => {
  try {
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.from) ? req.query.from : `${today().slice(0, 7)}-01`;
    const to   = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.to)   ? req.query.to   : today();

    const bills = await database.all(
      `SELECT 'purchase'       AS entry_type,
              'in'             AS direction,
              pu.id,
              pu.supplier_ref  AS ref,
              pu.created_at,
              p.name           AS product_name,
              pu.qty_added     AS qty,
              NULL             AS buyer_name
         FROM purchases pu
         JOIN products p ON p.id = pu.product_id
        WHERE pu.created_at::date >= ?::date AND pu.created_at::date <= ?::date

        UNION ALL

        SELECT 'return'        AS entry_type,
               'in'            AS direction,
               sr.id,
               NULL            AS ref,
               sr.created_at,
               p.name          AS product_name,
               sr.qty_returned AS qty,
               pr.name         AS buyer_name
          FROM stock_returns sr
          JOIN products p        ON p.id  = sr.product_id
          JOIN dsr_sessions s    ON s.id  = sr.dsr_id
          JOIN profiles pr       ON pr.id = s.buyer_id
         WHERE sr.created_at::date >= ?::date AND sr.created_at::date <= ?::date

        UNION ALL

        -- Outward: stock dispatched to a route via a load-in save.
        SELECT 'dispatch'      AS entry_type,
               'out'           AS direction,
               d.id,
               NULL            AS ref,
               d.created_at,
               p.name          AS product_name,
               d.qty           AS qty,
               pr.name         AS buyer_name
          FROM dispatches d
          JOIN products p        ON p.id  = d.product_id
          JOIN dsr_sessions s    ON s.id  = d.dsr_id
          JOIN profiles pr       ON pr.id = s.buyer_id
         WHERE d.created_at::date >= ?::date AND d.created_at::date <= ?::date

        ORDER BY 5 DESC, 3 DESC`,
      [from, to, from, to, from, to],
    );

    const inventory = await database.all(
      "SELECT id, name, warehouse_stock, unit_price, created_by, created_at, updated_by, updated_at FROM products ORDER BY id",
    );

    res.json({ filters: { from, to }, bills, inventory });
  } catch (error) {
    console.error("Failed to generate inventory report", error);
    fail(res, 500, "Unable to generate the inventory report.");
  }
});

app.get("/api/reports/performance", async (req, res) => {
  try {
    const profileId = positiveInteger(req.query?.profileId) ?? null;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.from) ? req.query.from : `${today().slice(0, 7)}-01`;
    const to   = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.to)   ? req.query.to   : today();

    // Overall summary
    const summary = await database.get(
      // total_revenue sums item-level line_total (not s.total_sales): joining
      // sessions to items would otherwise count each session's sales once per
      // line item, inflating the figure.
      `SELECT COUNT(DISTINCT s.id)              AS session_count,
              COALESCE(SUM(i.qty_sold), 0)      AS total_qty,
              COALESCE(SUM(i.line_total), 0)    AS total_revenue
         FROM dsr_sessions s
         JOIN dsr_items i ON i.dsr_id = s.id
        WHERE s.status = 'SETTLED'
          AND s.date >= ? AND s.date <= ?
          AND (?::int IS NULL OR s.buyer_id = ?)`,
      [from, to, profileId, profileId],
    );

    let rows = [];
    if (profileId !== null) {
      // Product-level breakdown for selected profile
      rows = await database.all(
        // Items must be filtered to this buyer/date/status inside the join
        // itself (a subquery), not just in the dsr_sessions ON clause — a
        // LEFT JOIN filter in the ON clause only nulls out unmatched
        // sessions, it doesn't drop the dsr_items row, so every buyer's
        // all-time sales of a product were being summed in instead of just
        // this profile's selected range.
        `SELECT p.id AS product_id, p.name AS product_name,
                COALESCE(SUM(x.qty_sold), 0)   AS total_qty,
                COALESCE(SUM(x.line_total), 0) AS total_revenue,
                COUNT(DISTINCT CASE WHEN x.qty_sold > 0 THEN x.dsr_id END) AS session_count
           FROM products p
           LEFT JOIN (
             SELECT i.product_id, i.dsr_id, i.qty_sold, i.line_total
               FROM dsr_items i
               JOIN dsr_sessions s ON s.id = i.dsr_id
              WHERE s.status = 'SETTLED'
                AND s.date >= ? AND s.date <= ?
                AND s.buyer_id = ?
           ) x ON x.product_id = p.id
          GROUP BY p.id, p.name
          ORDER BY p.id`,
        [from, to, profileId],
      );
    } else {
      // Per-profile totals with individual product breakdown
      const profileRows = await database.all(
        `SELECT pr.id AS profile_id, pr.name AS buyer_name,
                COUNT(DISTINCT s.id)              AS session_count,
                COALESCE(SUM(i.qty_sold), 0)      AS total_qty,
                COALESCE(SUM(i.line_total), 0)    AS total_revenue
           FROM profiles pr
           LEFT JOIN dsr_sessions s ON s.buyer_id = pr.id
             AND s.status = 'SETTLED' AND s.date >= ? AND s.date <= ?
           LEFT JOIN dsr_items i ON i.dsr_id = s.id
          GROUP BY pr.id, pr.name
          ORDER BY total_qty DESC, pr.id`,
        [from, to],
      );
      // Product breakdown per profile
      const productRows = await database.all(
        `SELECT s.buyer_id AS profile_id, p.name AS product_name,
                COALESCE(SUM(i.qty_sold), 0)   AS total_qty,
                COALESCE(SUM(i.line_total), 0) AS total_revenue
           FROM dsr_items i
           JOIN dsr_sessions s ON s.id = i.dsr_id
             AND s.status = 'SETTLED' AND s.date >= ? AND s.date <= ?
           JOIN products p ON p.id = i.product_id
          WHERE i.qty_sold > 0
          GROUP BY s.buyer_id, p.id
          ORDER BY s.buyer_id, p.id`,
        [from, to],
      );
      const productsByProfile = new Map();
      for (const r of productRows) {
        if (!productsByProfile.has(r.profile_id)) productsByProfile.set(r.profile_id, []);
        productsByProfile.get(r.profile_id).push({ product_name: r.product_name, total_qty: r.total_qty, total_revenue: roundMoney(r.total_revenue) });
      }
      rows = profileRows.map((p) => ({
        ...p,
        total_revenue: roundMoney(p.total_revenue),
        products: productsByProfile.get(p.profile_id) ?? [],
      }));
    }

    res.json({
      filters: { profileId, from, to },
      summary: {
        session_count: summary.session_count,
        total_qty:     summary.total_qty,
        total_revenue: roundMoney(summary.total_revenue),
      },
      rows: profileId !== null ? rows.map((r) => ({ ...r, total_revenue: roundMoney(r.total_revenue) })) : rows,
    });
  } catch (error) {
    console.error("Failed to generate performance report", error);
    fail(res, 500, "Unable to generate the performance report.");
  }
});

app.get("/api/reports/profile-stock", async (req, res) => {
  try {
    // For every buyer profile, get their latest session's item-level closing stock.
    // "Stock on hand" = what the buyer still has after their most recent route day.
    const rows = await database.all(
      `SELECT
         pr.id           AS profile_id,
         pr.name         AS buyer_name,
         s.id            AS session_id,
         s.date          AS session_date,
         s.status,
         p.name          AS product_name,
         i.opening_stock,
         i.loaded_stock,
         i.closing_stock,
         i.qty_sold
       FROM profiles pr
       LEFT JOIN dsr_sessions s ON s.id = (
         SELECT id FROM dsr_sessions
          WHERE buyer_id = pr.id
          ORDER BY id DESC LIMIT 1
       )
       LEFT JOIN dsr_items i ON i.dsr_id = s.id
       LEFT JOIN products p  ON p.id = i.product_id
       ORDER BY pr.name, p.id`,
    );

    // Group by profile
    const profileMap = new Map();
    for (const row of rows) {
      if (!profileMap.has(row.profile_id)) {
        profileMap.set(row.profile_id, {
          profile_id:   row.profile_id,
          buyer_name:   row.buyer_name,
          session_id:   row.session_id,
          session_date: row.session_date,
          status:       row.status,
          products:     [],
        });
      }
      if (row.product_name) {
        profileMap.get(row.profile_id).products.push({
          product_name:  row.product_name,
          opening_stock: row.opening_stock ?? 0,
          loaded_stock:  row.loaded_stock  ?? 0,
          closing_stock: row.closing_stock ?? 0,
          qty_sold:      row.qty_sold      ?? 0,
        });
      }
    }

    res.json({ profiles: [...profileMap.values()] });
  } catch (error) {
    console.error("Failed to generate profile stock report", error);
    fail(res, 500, "Unable to generate the profile stock report.");
  }
});

app.get("/api/reports/product-sales", async (req, res) => {
  try {
    const profileId = positiveInteger(req.query?.profileId) ?? null;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.from) ? req.query.from : `${today().slice(0, 7)}-01`;
    const to   = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.to)   ? req.query.to   : today();

    // Summary across all settled sessions in range
    const summary = await database.get(
      `SELECT COUNT(DISTINCT s.id)              AS session_count,
              COALESCE(SUM(s.total_sales), 0)    AS total_sales,
              COALESCE(SUM(s.total_payments), 0) AS total_payments
         FROM dsr_sessions s
        WHERE s.status = 'SETTLED'
          AND s.date >= ? AND s.date <= ?
          AND (?::int IS NULL OR s.buyer_id = ?)`,
      [from, to, profileId, profileId],
    );

    // Product-wise aggregation — LEFT JOIN so every product appears even with zero sales
    const products = await database.all(
      `SELECT p.id AS product_id, p.name AS product_name, p.unit_price AS current_price,
              COALESCE(SUM(i.qty_sold), 0)   AS total_qty_sold,
              COALESCE(SUM(i.line_total), 0) AS total_revenue,
              COUNT(DISTINCT CASE WHEN i.qty_sold > 0 THEN i.dsr_id END) AS session_count
         FROM products p
         LEFT JOIN (
           SELECT di.product_id, di.dsr_id, di.qty_sold, di.line_total
             FROM dsr_items di
             JOIN dsr_sessions ds ON ds.id = di.dsr_id
               AND ds.status = 'SETTLED'
               AND ds.date >= ? AND ds.date <= ?
               AND (?::int IS NULL OR ds.buyer_id = ?)
         ) i ON i.product_id = p.id
        GROUP BY p.id, p.name, p.unit_price
        ORDER BY p.id`,
      [from, to, profileId, profileId],
    );

    // Per-buyer breakdown — only when no profile filter is applied
    let byBuyer = [];
    if (profileId === null) {
      byBuyer = await database.all(
        `SELECT pr.id AS buyer_id, pr.name AS buyer_name,
                COUNT(DISTINCT s.id)              AS session_count,
                COALESCE(SUM(s.total_sales), 0)    AS total_sales,
                COALESCE(SUM(s.total_payments), 0) AS total_payments
           FROM profiles pr
           LEFT JOIN dsr_sessions s ON s.buyer_id = pr.id
             AND s.status = 'SETTLED'
             AND s.date >= ? AND s.date <= ?
          GROUP BY pr.id, pr.name
          ORDER BY total_sales DESC, pr.id`,
        [from, to],
      );
    }

    res.json({
      filters: { profileId, from, to },
      summary: {
        session_count: summary.session_count,
        total_sales:    roundMoney(summary.total_sales),
        total_payments: roundMoney(summary.total_payments),
      },
      products: products.map((p) => ({ ...p, total_revenue: roundMoney(p.total_revenue) })),
      byBuyer:  byBuyer.map((b)  => ({
        ...b,
        total_sales:    roundMoney(b.total_sales),
        total_payments: roundMoney(b.total_payments),
      })),
    });
  } catch (error) {
    console.error("Failed to generate product sales report", error);
    fail(res, 500, "Unable to generate the product sales report.");
  }
});

app.get("/api/reports/sku-matrix", async (req, res) => {
  try {
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.from) ? req.query.from : `${today().slice(0, 7)}-01`;
    const to   = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.to)   ? req.query.to   : today();

    const products = await database.all(`SELECT id, name FROM products ORDER BY id`);
    const profiles = await database.all(`SELECT id, name FROM profiles ORDER BY name`);

    // Flat qty-sold totals per profile per product for the range — pivoted into
    // a matrix below so every profile and every product appears, even at zero.
    const sales = await database.all(
      `SELECT s.buyer_id AS profile_id, i.product_id,
              COALESCE(SUM(i.qty_sold), 0) AS qty
         FROM dsr_items i
         JOIN dsr_sessions s ON s.id = i.dsr_id
        WHERE s.status = 'SETTLED' AND s.date >= ? AND s.date <= ?
        GROUP BY s.buyer_id, i.product_id`,
      [from, to],
    );

    const qtyByProfile = new Map();
    for (const row of sales) {
      if (!qtyByProfile.has(row.profile_id)) qtyByProfile.set(row.profile_id, new Map());
      qtyByProfile.get(row.profile_id).set(row.product_id, Number(row.qty));
    }

    const rows = profiles
      .map((pr) => {
        const qtyMap = qtyByProfile.get(pr.id);
        const qty = products.map((p) => qtyMap?.get(p.id) ?? 0);
        const total_qty = qty.reduce((a, b) => a + b, 0);
        return { profile_id: pr.id, buyer_name: pr.name, qty, total_qty };
      })
      .sort((a, b) => b.total_qty - a.total_qty || a.profile_id - b.profile_id);

    const columnTotals = products.map((_, idx) => rows.reduce((sum, r) => sum + r.qty[idx], 0));
    const grandTotal = columnTotals.reduce((a, b) => a + b, 0);

    res.json({
      filters: { from, to },
      products: products.map((p) => ({ id: p.id, name: p.name })),
      rows,
      columnTotals,
      grandTotal,
    });
  } catch (error) {
    console.error("Failed to generate SKU matrix report", error);
    fail(res, 500, "Unable to generate the SKU matrix report.");
  }
});

app.get("/api/reports/payments", async (req, res) => {
  try {
    const profileId = positiveInteger(req.query?.profileId) ?? null;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.from) ? req.query.from : `${today().slice(0, 7)}-01`;
    const to   = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.to)   ? req.query.to   : today();

    // Grouped and filtered by the payment's own paid_at (in IST, matching
    // today()/firstOfMonth() above) — NOT s.date, which is the route's open
    // date and stays frozen while a session is IN_PROGRESS, even as payments
    // keep getting added to it on later real days. Filtering on s.date made
    // recent payments on a long-open route invisible to any recent-date
    // filter; see the investigation that preceded this fix.
    await ensureCommissions();
    await ensureEmptyPackSkus();
    const rows = await database.all(
      // to_char(...), not ::date — a native `date` value comes back from
      // node-pg as a JS Date (serialised with a timezone-shifted ISO string,
      // not the plain 'YYYY-MM-DD' every other date field in this app uses).
      // to_char always returns text, matching s.date's existing shape.
      `SELECT p.id, p.dsr_id, p.method, p.label_info, p.amount, p.created_by, p.paid_at,
              to_char(p.paid_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS date,
              pr.name AS buyer_name, pr.id AS buyer_id,
              ce.product_name, ce.packets, ce.rate, ce.decided_by AS approved_by
         FROM payments p
         LEFT JOIN commission_entries ce ON ce.payment_id = p.id
         JOIN dsr_sessions s  ON s.id  = p.dsr_id
         JOIN profiles     pr ON pr.id = s.buyer_id
        WHERE (p.paid_at AT TIME ZONE 'Asia/Kolkata')::date >= ?::date
          AND (p.paid_at AT TIME ZONE 'Asia/Kolkata')::date <= ?::date
          AND (?::int IS NULL OR s.buyer_id = ?)
        ORDER BY (p.paid_at AT TIME ZONE 'Asia/Kolkata')::date DESC, p.paid_at DESC`,
      [from, to, profileId, profileId],
    );

    // Empty packet entries name today's products, including ones collected
    // under an old family name that has since been moved.
    const packRows = rows.filter((row) => row.method === "EMPTY_PACKETS");
    if (packRows.length) {
      const items = await database.all(`${PACK_ITEM_SELECT} WHERE ei.payment_id = ANY(?::int[]) ORDER BY ei.id`, [packRows.map((r) => r.id)]);
      for (const row of packRows) {
        const own = items.filter((i) => i.payment_id === row.id);
        if (!own.length) continue;
        // The label is "date · note · product list"; only the list is redone.
        const note = String(row.label_info || "").split(" · ").slice(0, -1);
        row.label_info = [...note, own.map((i) => `${i.type_name} x${i.qty}`).join(", ")].join(" · ");
      }
    }

    // Group into days
    const dayMap = new Map();
    let totalAmount = 0;
    const buyerSet = new Set();
    for (const row of rows) {
      const amount = roundMoney(row.amount);
      totalAmount = roundMoney(totalAmount + amount);
      buyerSet.add(row.buyer_id);
      if (!dayMap.has(row.date)) dayMap.set(row.date, { date: row.date, day_total: 0, payments: [] });
      const day = dayMap.get(row.date);
      day.day_total = roundMoney(day.day_total + amount);
      day.payments.push({ id: row.id, dsr_id: row.dsr_id, buyer_name: row.buyer_name, buyer_id: row.buyer_id, method: row.method, label_info: row.label_info, amount, created_by: row.created_by, paid_at: row.paid_at, product_name: row.product_name, packets: row.packets, rate: row.rate, approved_by: row.approved_by });
    }

    // Current balances + last settled date for all profiles
    const balances = await database.all(
      `SELECT pr.id, pr.name, pr.current_balance,
              (SELECT s2.date FROM dsr_sessions s2
                WHERE s2.buyer_id = pr.id AND s2.status = 'SETTLED'
                ORDER BY s2.date DESC, s2.id DESC LIMIT 1) AS last_settled
         FROM profiles pr
        ORDER BY pr.name`,
    );

    res.json({
      filters: { from, to, profileId },
      summary: { total_payments: totalAmount, payment_count: rows.length, buyer_count: buyerSet.size },
      days: [...dayMap.values()],
      balances: balances.map((b) => ({ ...b, current_balance: roundMoney(b.current_balance) })),
    });
  } catch (error) {
    console.error("Failed to generate payments report", error);
    fail(res, 500, "Unable to generate payments report.");
  }
});

app.get("/api/reports/empty-packs", async (req, res) => {
  try {
    const profileId = positiveInteger(req.query?.profileId) ?? null;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.from) ? req.query.from : `${today().slice(0, 7)}-01`;
    const to   = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.to)   ? req.query.to   : today();
    res.json(await buildEmptyPacksReport(from, to, profileId));
  } catch (error) {
    console.error("Failed to generate empty packs report", error);
    fail(res, 500, "Unable to generate the empty packs report.");
  }
});

app.get("/api/reports/empty-packs.csv", async (req, res) => {
  try {
    const profileId = positiveInteger(req.query?.profileId) ?? null;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.from) ? req.query.from : `${today().slice(0, 7)}-01`;
    const to   = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.to)   ? req.query.to   : today();
    const data = await buildEmptyPacksReport(from, to, profileId);
    const csv = buildEmptyPacksCsv(data);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="empty-packs-${from}-to-${to}.csv"`);
    res.send(csv);
  } catch (error) {
    console.error("Failed to generate empty packs CSV report", error);
    fail(res, 500, "Unable to generate the empty packs CSV report.");
  }
});

app.get("/api/reports/settlement", async (req, res) => {
  try {
    const profileId = positiveInteger(req.query?.profileId) ?? null;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.from) ? req.query.from : `${today().slice(0, 7)}-01`;
    const to   = /^\d{4}-\d{2}-\d{2}$/.test(req.query?.to)   ? req.query.to   : today();

    const sessions = await database.all(
      `SELECT s.id, s.date, pr.name AS buyer_name,
              s.prev_balance, s.total_sales, s.total_payments, s.updated_balance,
              s.created_by, s.created_at, s.updated_by, s.updated_at
         FROM dsr_sessions s
         JOIN profiles pr ON pr.id = s.buyer_id
        WHERE s.status = 'SETTLED'
          AND s.date >= ? AND s.date <= ?
          AND (?::int IS NULL OR s.buyer_id = ?)
        ORDER BY s.date DESC, s.id DESC`,
      [from, to, profileId, profileId],
    );

    if (sessions.length === 0) {
      return res.json({ filters: { profileId, from, to }, sessions: [] });
    }

    const sessionIds = sessions.map((s) => s.id);
    const ph = sessionIds.map(() => "?").join(",");

    const items = await database.all(
      `SELECT di.dsr_id, di.product_id, p.name AS product_name,
              (di.opening_stock + di.loaded_stock) AS dispatch,
              di.closing_stock, di.qty_sold, di.unit_price, di.line_total
         FROM dsr_items di
         JOIN products p ON p.id = di.product_id
        WHERE di.dsr_id IN (${ph})
        ORDER BY di.dsr_id, p.id`,
      sessionIds,
    );

    const payments = await database.all(
      `SELECT dsr_id, method, label_info, amount
         FROM payments
        WHERE dsr_id IN (${ph})
        ORDER BY paid_at ASC`,
      sessionIds,
    );

    const itemsBySession = {};
    for (const item of items) {
      (itemsBySession[item.dsr_id] ||= []).push({ ...item, line_total: roundMoney(item.line_total) });
    }
    const paymentsBySession = {};
    for (const payment of payments) {
      (paymentsBySession[payment.dsr_id] ||= []).push({ ...payment, amount: roundMoney(payment.amount) });
    }

    res.json({
      filters: { profileId, from, to },
      sessions: sessions.map((s) => ({
        ...s,
        total_sales:     roundMoney(s.total_sales),
        total_payments:  roundMoney(s.total_payments),
        updated_balance: roundMoney(s.updated_balance),
        items:    itemsBySession[s.id]    || [],
        payments: paymentsBySession[s.id] || [],
      })),
    });
  } catch (error) {
    console.error("Failed to generate settlement report", error);
    fail(res, 500, "Unable to generate the settlement report.");
  }
});

app.get("/{*splat}", (_req, res) => res.sendFile(path.join(publicDir, "index.html")));

// Export the Express app so it can be used both as a Vercel serverless handler
// (api/index.js) and by the local dev server (local.js). Schema init and
// `app.listen` are handled in local.js, not here.
export default app;

// Exported for tests: the id-shift is the one operation that rewrites primary
// keys across history, so it needs to be exercisable inside a rollback.
export { shiftProductIdsFrom, resyncProductSequence, PRODUCT_CHILD_TABLES };