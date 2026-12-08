import { expect, it } from "vitest";
import { packageName } from "./index.js";

it("is wired into the workspace", () => {
  expect(packageName).toBe("@oam/model");
});
