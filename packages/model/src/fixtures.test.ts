import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { validateAgainst } from "@oam/test-kit";
import { describe, expect, it } from "vitest";

// Hand-written example responses, validated against the vendored, pinned Open Responses spec.
const spec = fileURLToPath(new URL("../../test-kit/schemas/open-responses/2026-04-24/openapi.json", import.meta.url));
const responseSchema = `${spec}#/components/schemas/ResponseResource`;

function fixture(name: string): Record<string, unknown> {
  const file = new URL(`../test/fixtures/responses/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

describe("ResponseResource fixtures (Open Responses 2026-04-24)", () => {
  it.each(["text", "tool-call", "failed"])("%s.json is valid", async (name) => {
    expect(await validateAgainst(responseSchema, fixture(name))).toEqual({ valid: true, issues: [] });
  });

  it("fails with a precise pointer when a required top-level field is removed", async () => {
    const { status: _removed, ...withoutStatus } = fixture("text");
    const result = await validateAgainst(responseSchema, withoutStatus);
    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.pointer)).toEqual(["/status"]);
  });

  it("points into the output item when a required item field is removed", async () => {
    const response = fixture("tool-call");
    const [call] = response.output as Record<string, unknown>[];
    delete call?.call_id;
    const result = await validateAgainst(responseSchema, response);
    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.pointer)).toContain("/output/0/call_id");
  });
});
