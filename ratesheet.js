// The owner's product sheet of 18 Dec 2026, applied once: one commission rate and
// one empty packet setting for each product, under the app's own product names.
// Later changes made in the app are never overwritten.
import { withTransaction } from "./database.js";
import { ensureCommissions } from "./commissions.js";
import { ensureEmptyPackSkus, syncSkuTypes } from "./emptypacks.js";

const SHEET_KEY = "rate_sheet_2026_12_18";

// [product, commission Rs a packet, empty packet Rs a packet (null = no scheme)]
export const RATE_SHEET = [
  ["Lights 20s", 3.5, null],
  ["Red 20s", 3.5, null],
  ["Advance 20s", 3.5, null],
  ["Fuse 20s", 3.5, null],
  ["Vista Forest 20s", 3.5, null],
  ["Blue Advance 20s", 4, null],
  ["Red Advance 20s", 4, null],
  ["Lights 10s", 1.7, null],
  ["Red 10s", 1.7, null],
  ["Advance 10s", 1.7, null],
  ["Compact 10s", 1.5, null],
  ["Fuse 10s", 1.7, null],
  ["Clove 10s", 1.7, null],
  ["Fine touch 10s", 1, null],
  ["Filter Black 12s", 1.5, null],
  ["FS Crush Tropical 10s", 0.7, null],
  ["FS Clove Crush 69mm 10s", 0.7, 5],
  ["FS Clove Crush 64mm 10s", 0.7, null],
  ["FS King 10s", 1.5, 10],
  ["FS Special 10s", 0.5, null],
  ["Stellar CB 69mm 10s", 0.7, 10],
  ["Stellar CB 64mm 10s", 0.5, null],
  ["Stellar Fruity Mix 10s", 0.7, 10],
  ["Stellar Mode On", 0.7, 10],
  ["Stellar Paan Mix 20s", 2.5, null],
  ["Stellar Paan Pro 16s", 1, 20],
  ["Stellar Define 20s", 2.5, 10],
  ["Stellar Define Pro 16s", 1, 20],
  ["Stellar Shift 20s", 2.5, 10],
  ["Stellar Shift Pro 16s", 1, 20],
  ["Stellar Shift Duos 20s", 2.6, 10],
  ["Stellar Edge 10s", 1, null],
  ["Originals 10s", 0.3, null],
  ["Cavenders Gold (Red) 10s", 0.4, null],
  ["Cavenders Smooth (Blue) 10s", 0.4, null],
  ["IMLI 150MRP", 7, null],
  ["IMLI 200MRP", 10, null],
  ["Lemon", 10, null],
  ["Tic Tac Jar", 4, null],
  ["Tic Tac Hanger", 2, null],
  ["Kinder Joy 8pcs", 15, null],
  ["Kinder Joy Bons", null, null],
];

const nameKey = (name) => String(name).toLowerCase().replace(/[^a-z0-9]/g, "");

async function apply(tx) {
  await tx.get("SELECT pg_advisory_xact_lock(727005)");
  if (await tx.get("SELECT value FROM app_settings WHERE key = ?", [SHEET_KEY])) return;
  await syncSkuTypes(tx);
  const products = await tx.all("SELECT id, name FROM products");
  const byName = new Map(products.map((p) => [nameKey(p.name), p]));
  // en-CA gives YYYY-MM-DD.
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  for (const [name, commission, empty] of RATE_SHEET) {
    const product = byName.get(nameKey(name));
    if (!product) continue;
    await tx.all(
      `INSERT INTO commission_rates (name, rate) VALUES (?, ?)
       ON CONFLICT (name) DO UPDATE SET rate = EXCLUDED.rate, updated_at = now()`,
      [product.name, commission],
    );
    const type = await tx.get("SELECT id FROM empty_pack_types WHERE product_id = ?", [product.id]);
    if (!type) continue;
    await tx.all("UPDATE empty_pack_types SET enabled = ? WHERE id = ?", [empty !== null, type.id]);
    if (empty === null) continue;
    await tx.all(
      `INSERT INTO empty_pack_rates (type_id, rate, valid_from) VALUES (?, ?, ?)
       ON CONFLICT (type_id, valid_from) DO UPDATE SET rate = EXCLUDED.rate`,
      [type.id, empty, today],
    );
  }
  // Rows under any other spelling are the duplicates.
  for (const row of await tx.all("SELECT id, name FROM commission_rates")) {
    if (byName.get(nameKey(row.name))?.name !== row.name) await tx.all("DELETE FROM commission_rates WHERE id = ?", [row.id]);
  }
  await tx.run("INSERT INTO app_settings (key, value) VALUES (?, ?) RETURNING key", [SHEET_KEY, "done"]);
}

let readyPromise = null;
export function ensureRateSheet() {
  if (!readyPromise) {
    readyPromise = (async () => {
      await ensureCommissions();
      await ensureEmptyPackSkus();
      await withTransaction(apply);
    })().catch((error) => {
      readyPromise = null; // try again on the next request
      throw error;
    });
  }
  return readyPromise;
}
