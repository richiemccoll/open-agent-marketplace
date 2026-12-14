import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import seed from "./products.json" with { type: "json" };

export const sku = z.string().regex(/^[A-Z0-9-]{1,32}$/);
export const price = z.int().nonnegative();
export const product = z.strictObject({
  sku,
  name: z.string().min(1).max(120),
  priceMinor: price.describe("Price in pence"),
  currency: z.literal("GBP"),
});
const summaries = z.array(product.pick({ sku: true, name: true }));
export const resultLimit = 5;

function initialize(db: DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0) {
      db.exec(`
        CREATE TABLE products (
          sku TEXT PRIMARY KEY CHECK (length(sku) BETWEEN 1 AND 32 AND sku NOT GLOB '*[^A-Z0-9-]*'),
          name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
          price_minor INTEGER NOT NULL CHECK (price_minor BETWEEN 0 AND 9007199254740991),
          currency TEXT NOT NULL CHECK (currency = 'GBP')
        ) STRICT;
        CREATE INDEX products_by_price ON products(price_minor, sku);
        PRAGMA user_version = 1;
      `);
      const insert = db.prepare("INSERT INTO products (sku, name, price_minor, currency) VALUES (?, ?, ?, ?)");
      for (const item of z.array(product).parse(seed)) {
        insert.run(item.sku, item.name, item.priceMinor, item.currency);
      }
    } else if (version !== 1) {
      throw new Error(`Unsupported catalog schema version ${version}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export type Products = ReturnType<typeof openProducts>;

export function openProducts(path: string) {
  const db = new DatabaseSync(path);
  try {
    initialize(db);
    // SQLite's lower() only handles ASCII. Use the same casing rules as the query.
    db.function("lowercase", { deterministic: true }, (value) => String(value).toLowerCase());
    const lookup = db.prepare("SELECT sku, name, price_minor AS priceMinor, currency FROM products WHERE sku = ?");
    const list = db.prepare("SELECT sku, name FROM products ORDER BY price_minor, sku");
    // Match every word literally. COUNT runs before LIMIT so the client sees the full match count.
    const search = db.prepare(`
      SELECT sku, name, price_minor AS priceMinor, currency, count(*) OVER () AS total
      FROM products
      WHERE price_minor <= ?
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?) AS word WHERE instr(lowercase(products.name), word.value) = 0
        )
      ORDER BY price_minor, sku
      LIMIT ?
    `);
    return {
      get(id: string) {
        const row = lookup.get(id);
        return row && product.parse(row);
      },
      list() {
        return summaries.parse(list.all());
      },
      search({ query, maxPrice = Number.MAX_SAFE_INTEGER }: { query: string; maxPrice?: number | undefined }) {
        const words = query.trim().toLowerCase().split(/\s+/);
        const rows = search.all(maxPrice, JSON.stringify(words), resultLimit);
        return {
          products: rows.map(({ total, ...item }) => product.parse(item)),
          total: Number(rows[0]?.total ?? 0),
        };
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
