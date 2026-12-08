import { describe, expect, it } from "vitest";
import { assertDefined } from "./index.js";

describe("assertDefined", () => {
  it("returns the value when defined", () => {
    expect(assertDefined(0)).toBe(0);
    expect(assertDefined("")).toBe("");
  });

  it("throws on null and undefined", () => {
    expect(() => assertDefined(null)).toThrow("Expected value to be defined");
    expect(() => assertDefined(undefined, "missing")).toThrow("missing");
  });
});
