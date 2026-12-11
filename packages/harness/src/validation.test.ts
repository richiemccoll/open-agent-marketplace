import { describe, expect, it } from "vitest";
import { compileArgumentValidator } from "./validation.js";

// TASK-012 step 12.5: see internal/docs/backlog/E02-agent-harness/TASK-012.md → Breakdown.

const priceSchema = {
  type: "object",
  properties: {
    sku: { type: "string", minLength: 1 },
    quantity: { type: "integer", minimum: 1 },
    currency: { enum: ["EUR", "USD"] },
  },
  required: ["sku"],
  additionalProperties: false,
};

describe("compileArgumentValidator", () => {
  const validate = compileArgumentValidator(priceSchema);

  it("returns no messages for valid arguments", () => {
    expect(validate({ sku: "espresso", quantity: 2, currency: "EUR" })).toEqual([]);
  });

  it("reports a missing required property at the root", () => {
    expect(validate({})).toEqual(["(root) must have required property 'sku'"]);
  });

  it("reports a wrong type with the property's path", () => {
    expect(validate({ sku: 42 })).toEqual(["/sku must be string"]);
  });

  it("reports every error, not just the first", () => {
    const messages = validate({ sku: "", quantity: 0, currency: "GBP" });
    expect(messages).toHaveLength(3);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\/sku /),
        expect.stringMatching(/^\/quantity /),
        expect.stringMatching(/^\/currency /),
      ]),
    );
  });

  it("reports unexpected properties when additionalProperties is false", () => {
    expect(validate({ sku: "espresso", discount: 10 })).toEqual(["(root) must NOT have additional properties"]);
  });

  it("supports formats", () => {
    const validateDate = compileArgumentValidator({
      type: "object",
      properties: { on: { type: "string", format: "date" } },
    });
    expect(validateDate({ on: "2026-12-11" })).toEqual([]);
    expect(validateDate({ on: "11/12/2026" })).toEqual(['/on must match format "date"']);
  });

  it("doesn't fill in defaults or coerce types", () => {
    const validateQty = compileArgumentValidator({
      type: "object",
      properties: { quantity: { type: "integer", default: 1 } },
    });
    const args: Record<string, unknown> = { quantity: "2" };

    expect(validateQty(args)).toEqual(["/quantity must be integer"]);
    expect(args).toEqual({ quantity: "2" });

    const empty: Record<string, unknown> = {};
    validateQty(empty);
    expect(empty).toEqual({});
  });

  it("accepts any object when the schema has no constraints", () => {
    expect(compileArgumentValidator({ type: "object" })({ anything: [1, 2, 3] })).toEqual([]);
  });

  it("throws on a schema Ajv can't compile", () => {
    expect(() => compileArgumentValidator({ type: "not-a-type" })).toThrow();
  });
});
