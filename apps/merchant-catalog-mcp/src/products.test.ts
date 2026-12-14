import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { openProducts } from "./products.js";

it("seeds a new file once and preserves changes and deletions on reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oam-products-"));
  const file = join(directory, "catalog.sqlite");
  try {
    openProducts(file).close();
    const db = new DatabaseSync(file);
    try {
      db.exec(
        "UPDATE products SET price_minor=4200, name='Élan running shoes' WHERE sku='RUN-01'; DELETE FROM products WHERE sku='RUN-02'",
      );
      expect(() => db.exec("UPDATE products SET price_minor=-1")).toThrow();
      expect(() => db.exec("UPDATE products SET price_minor=42.5")).toThrow();
    } finally {
      db.close();
    }
    const products = openProducts(file);
    try {
      expect(products.get("RUN-01")?.priceMinor).toBe(4200);
      expect(products.get("RUN-02")).toBeUndefined();
      expect(products.list().map((item) => item.sku)).not.toContain("RUN-02");
      expect(products.search({ query: "SHOES élan", maxPrice: 4200 })).toEqual({
        products: [products.get("RUN-01")],
        total: 1,
      });
    } finally {
      products.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("matches search terms literally in an in-memory catalog", () => {
  const products = openProducts(":memory:");
  try {
    for (const query of ["%", "_", "O'Neil"]) {
      expect(products.search({ query })).toEqual({ products: [], total: 0 });
    }
    expect(products.get("RUN-01")?.priceMinor).toBe(5999);
  } finally {
    products.close();
  }
});
