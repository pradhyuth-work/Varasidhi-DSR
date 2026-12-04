// Product schemes: a scheme price and an on/off switch per product, plus one
// master switch. While a product's scheme and the master are both on, DSR
// lines are billed at the scheme price (see billedPrice in server.js).
import { withTransaction } from "./database.js";

const SEED_KEY = "scheme_seed_v1";

// [name, unit price, scheme price], as supplied by the business on 2026-12-01.
// Products not listed here start with no scheme price.
export const SEED = [
  ["Lights 20s", 444, 438],
  ["Red 20s", 444, 424],
  ["Advance 20s", 444, 436],
  ["Fuse 20s", 444, 424],
  ["Vista Forest 20s", 444, 424],
  ["Blue Advance 20s", 360, 300],
  ["Red Advance 20s", 360, 300],
  ["Lights 10s", 222, 219],
  ["Red 10s", 222, 212],
  ["Advance 10s", 222, 218],
  ["Compact 10s", 110, 107.4],
  ["Fuse 10s", 222, 212],
  ["Clove 10s", 222, 222],
  ["Fine touch 10s", 180, 180],
  ["Filter Black 12s", 249, 239],
];

export const SCHEME_DDL = `
ALTER TABLE products ADD COLUMN IF NOT EXISTS scheme_price double precision;
ALTER TABLE products ADD COLUMN IF NOT EXISTS scheme_enabled boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS app_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
ALTER TABLE app_settings ENABLE ROW LEVEL SECURITY;
`;

// Dec-26 trade offer: new scheme price (effective PTR) per product, applied once.
const SEED_KEY_V2 = "scheme_seed_v2_dec26";
export const SEED_V2 = [
  ["Advance 20s", 436],
  ["Red 20s", 424],
  ["Blue Advance 20s", 330],
  ["Red Advance 20s", 330],
  ["Advance 10s", 218],
  ["Red 10s", 212],
  ["Compact 10s", 109.4],
];

const nameKey = (name) => String(name).toLowerCase().replace(/[^a-z0-9]/g, "");

// Runs on first use, so deploying needs no manual schema step. The price seed
// is applied exactly once; later edits made in the app are never overwritten.
let readyPromise = null;
export function ensureSchemes(applyPrice) {
  if (!readyPromise) {
    readyPromise = withTransaction(async (tx) => {
      await tx.get("SELECT pg_advisory_xact_lock(727002)");
      const { found } = await tx.get("SELECT to_regclass('app_settings') IS NOT NULL AS found");
      const v1Done = found && await tx.get("SELECT value FROM app_settings WHERE key = ?", [SEED_KEY]);
      if (v1Done) {
        // Later seeds only touch scheme prices, once each; edits made in the app after that stick.
        if (await tx.get("SELECT value FROM app_settings WHERE key = ?", [SEED_KEY_V2])) return;
        const current = await tx.all("SELECT id, name FROM products");
        const lookup = new Map(current.map((p) => [nameKey(p.name), p]));
        for (const [name, schemePrice] of SEED_V2) {
          const product = lookup.get(nameKey(name));
          if (!product) {
            console.warn(`Scheme seed v2: no product named "${name}"`);
            continue;
          }
          await tx.run("UPDATE products SET scheme_price = ? WHERE id = ?", [schemePrice, product.id]);
        }
        await tx.run("INSERT INTO app_settings (key, value) VALUES (?, ?) RETURNING key", [SEED_KEY_V2, "done"]);
        return;
      }
      // No parameters, so pg accepts several statements in one call.
      await tx.all(SCHEME_DDL);
      const products = await tx.all("SELECT id, name, unit_price FROM products");
      const byName = new Map(products.map((p) => [nameKey(p.name), p]));
      for (const [name, unitPrice, schemePrice] of SEED) {
        const product = byName.get(nameKey(name));
        if (!product) {
          console.warn(`Scheme seed: no product named "${name}"`);
          continue;
        }
        if (Number(product.unit_price) !== unitPrice) {
          await applyPrice(tx, product.id, unitPrice, "Admin");
        }
        await tx.run("UPDATE products SET scheme_price = ? WHERE id = ?", [schemePrice, product.id]);
      }
      for (const [name, schemePrice] of SEED_V2) {
        const product = byName.get(nameKey(name));
        if (product) await tx.run("UPDATE products SET scheme_price = ? WHERE id = ?", [schemePrice, product.id]);
      }
      // RETURNING key: this table has no id column for run() to ask for.
      await tx.run("INSERT INTO app_settings (key, value) VALUES (?, ?) RETURNING key", [SEED_KEY, "done"]);
      await tx.run("INSERT INTO app_settings (key, value) VALUES (?, ?) RETURNING key", [SEED_KEY_V2, "done"]);
    }).catch((error) => {
      readyPromise = null; // try again on the next request
      throw error;
    });
  }
  return readyPromise;
}
