import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assertValid, validateAgainst } from "../src/index.js";

const orderSchema = fileURLToPath(new URL("./schemas/demo-order/v1/order.json", import.meta.url));
const openapi = fileURLToPath(new URL("./schemas/demo-openapi/v1/openapi.json", import.meta.url));
const invalidFixture = JSON.parse(readFileSync(new URL("./fixtures/invalid-order.json", import.meta.url), "utf8"));

describe("validateAgainst (Ajv, draft 2020-12)", () => {
  it("accepts a valid payload, resolving $ref to a sibling vendored schema offline", async () => {
    const result = await validateAgainst(orderSchema, { id: "ord_1", items: [{ sku: "a", price: 100 }] });
    expect(result).toEqual({ valid: true, issues: [] });
  });

  it("accepts a file: URL as well as a path", async () => {
    const result = await validateAgainst(new URL("./schemas/demo-order/v1/order.json", import.meta.url), {
      id: "ord_1",
      items: [{ sku: "a", price: 1 }],
    });
    expect(result.valid).toBe(true);
  });

  it("reports the JSON pointer of every failing field in an invalid fixture", async () => {
    const result = await validateAgainst(orderSchema, invalidFixture);
    expect(result.valid).toBe(false);
    expect(result.issues.map((i) => i.pointer).sort()).toEqual([
      "/coupon",
      "/createdAt",
      "/items/1/price",
      "/items/2/sku",
    ]);
  });

  it("validates against one schema inside an OpenAPI document via a JSON Pointer fragment", async () => {
    const order = `${openapi}#/components/schemas/Order`;
    expect(await validateAgainst(order, { id: "o1", total: { amount: 100 } })).toEqual({ valid: true, issues: [] });
    const result = await validateAgainst(order, { id: "o1", total: { amount: "100" } });
    expect(result.issues.map((i) => i.pointer)).toEqual(["/total/amount"]);
  });

  it("assertValid throws a message listing pointer: reason per line", async () => {
    await expect(assertValid(orderSchema, invalidFixture)).rejects.toThrow(/\n {2}\/items\/1\/price: must be integer/);
    await expect(assertValid(orderSchema, [])).rejects.toThrow(/\(root\): must be object/);
  });
});
