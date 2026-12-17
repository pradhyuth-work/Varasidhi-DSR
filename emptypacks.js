// Empty packet scheme, one row per product (SKU). Each product has its own
// switch and rupees a packet. The rows live in empty_pack_types, linked by
// product_id. The older family names (SHIFT, PRO, ...) stay as they were, so no
// past entry is rewritten; `moved_to` only says which product reports them.
import { database, withTransaction } from "./database.js";

const SEED_KEY = "empty_pack_sku_v1";
const nameKey = (name) => String(name).toLowerCase().replace(/[^a-z0-9]/g, "");

// Which products an old family name covered, tested on the normalised name.
const FAMILIES = {
  shift: (n) => n.includes("shift") && !n.includes("duo") && !n.includes("pro"),
  define: (n) => n.includes("define") && !n.includes("pro"),
  duos: (n) => n.includes("duo"),
  edge: (n) => n.includes("edge"),
  fsk: (n) => n.includes("fsking") || n === "fsk",
  pro: (n) => /(paan|define|shift)pro/.test(n),
  scb: (n) => n.includes("stellarcb") || n.startsWith("scb"),
  ccrush: (n) => n.includes("clovecrush"),
  fruit: (n) => n.includes("fruit"),
};

// Gives every product its (switched off) row. A packet type already named
// exactly like a product is taken over instead of duplicated.
export async function syncSkuTypes(db = database) {
  await db.all(
    `UPDATE empty_pack_types t SET product_id = p.id FROM products p
      WHERE t.product_id IS NULL AND t.moved_to IS NULL AND t.name = p.name
        AND NOT EXISTS (SELECT 1 FROM empty_pack_types x WHERE x.product_id = p.id)`,
  );
  await db.all(
    `INSERT INTO empty_pack_types (name, grp, sort_order, enabled, product_id)
     SELECT p.name, '', 1000, false, p.id FROM products p
      WHERE NOT EXISTS (SELECT 1 FROM empty_pack_types t WHERE t.product_id = p.id)
     ON CONFLICT (name) DO NOTHING`,
  );
}

export async function copyRates(tx, fromId, toId) {
  await tx.all(
    `INSERT INTO empty_pack_rates (type_id, rate, valid_from, created_by)
     SELECT ?::int, rate, valid_from, created_by FROM empty_pack_rates WHERE type_id = ?
     ON CONFLICT (type_id, valid_from) DO NOTHING`,
    [toId, fromId],
  );
}

async function moveOldSchemeToProducts(tx) {
  const oldTypes = await tx.all("SELECT id, name, enabled FROM empty_pack_types WHERE product_id IS NULL ORDER BY id");
  await syncSkuTypes(tx);
  const skus = await tx.all(
    "SELECT t.id, p.name FROM empty_pack_types t JOIN products p ON p.id = t.product_id",
  );
  for (const old of oldTypes) {
    const covers = FAMILIES[nameKey(old.name)];
    if (!covers) continue;
    const matches = skus.filter((s) => covers(nameKey(s.name)));
    for (const sku of matches) {
      await copyRates(tx, old.id, sku.id);
      await tx.all("UPDATE empty_pack_types SET enabled = ? WHERE id = ?", [old.enabled, sku.id]);
    }
    // Past packets can only be handed to a product when there is one choice.
    if (matches.length === 1) {
      await tx.all("UPDATE empty_pack_types SET moved_to = ? WHERE id = ?", [matches[0].id, old.id]);
    }
  }
}

// Runs on first use, so deploying needs no manual schema step. The move from
// family names to products happens exactly once.
let readyPromise = null;
export function ensureEmptyPackSkus() {
  if (!readyPromise) {
    readyPromise = withTransaction(async (tx) => {
      await tx.get("SELECT pg_advisory_xact_lock(727004)");
      // Looked up first: ALTER TABLE locks the table even as a no-op.
      const { count } = await tx.get(
        `SELECT COUNT(*)::int AS count FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'empty_pack_types'
            AND column_name IN ('enabled', 'product_id', 'moved_to')`,
      );
      if (count < 3) {
        await tx.all(`
          ALTER TABLE empty_pack_types ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true;
          ALTER TABLE empty_pack_types ADD COLUMN IF NOT EXISTS product_id INTEGER UNIQUE
            REFERENCES products(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;
          ALTER TABLE empty_pack_types ADD COLUMN IF NOT EXISTS moved_to INTEGER;
        `);
      }
      await tx.all("CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      await tx.all("ALTER TABLE app_settings ENABLE ROW LEVEL SECURITY");
      if (await tx.get("SELECT value FROM app_settings WHERE key = ?", [SEED_KEY])) return;
      await moveOldSchemeToProducts(tx);
      await tx.run("INSERT INTO app_settings (key, value) VALUES (?, ?) RETURNING key", [SEED_KEY, "done"]);
    }).catch((error) => {
      readyPromise = null; // try again on the next request
      throw error;
    });
  }
  return readyPromise;
}
