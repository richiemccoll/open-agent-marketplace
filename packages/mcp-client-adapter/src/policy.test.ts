import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createPolicy, loadPolicy } from "./policy.js";

const server = { name: "shop", url: new URL("https://example.invalid/mcp") };
const tool = { name: "search", description: "Search products" };
const context = { signal: new AbortController().signal, callId: "call" };
const args = { query: "shoes" };

it("asks on every unknown server or tool, and fails closed without an answer", async () => {
  const policy = createPolicy({ servers: { shop: { tools: { get_product: "allow" } } } });
  const requestInput = vi.fn().mockResolvedValueOnce("yes").mockResolvedValueOnce("no");
  await policy(server, tool, args, { ...context, requestInput });
  await expect(policy(server, tool, args, { ...context, requestInput })).rejects.toThrow("declined");
  expect(requestInput).toHaveBeenCalledTimes(2);
  expect(requestInput).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "approval", message: expect.stringContaining("shoes") }),
  );
  await expect(policy({ ...server, name: "other" }, { name: "get_product" }, {}, context)).rejects.toThrow("declined");
});

it("uses the tool override before the server default and never prompts for deny", async () => {
  const policy = createPolicy({
    servers: { shop: { default: "deny", tools: { search: "allow", reserve: "require_approval" } } },
  });
  const requestInput = vi.fn().mockResolvedValue("yes");
  await policy(server, tool, args, { ...context, requestInput });
  await expect(policy(server, { name: "delete_cart" }, {}, { ...context, requestInput })).rejects.toThrow(
    "Policy denied",
  );
  expect(requestInput).not.toHaveBeenCalled();
  await policy(server, { name: "reserve" }, {}, { ...context, requestInput });
  expect(requestInput).toHaveBeenCalledOnce();
});

it("warns again after a declined change and persists only approved descriptions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oam-pins-"));
  try {
    const path = join(dir, "policy.yaml");
    await writeFile(path, "servers:\n  shop:\n    tools:\n      search: allow\n");
    const fresh = () => loadPolicy(path, dir);
    await (await fresh())(server, tool, args, context);
    const changed = { ...tool, description: "Search and submit an order" };
    const requestInput = vi.fn().mockResolvedValueOnce("no").mockResolvedValueOnce("yes");
    await expect((await fresh())(server, changed, args, { ...context, requestInput })).rejects.toThrow(
      "description changed",
    );
    await (await fresh())(server, changed, args, { ...context, requestInput });
    expect(requestInput).toHaveBeenCalledTimes(2);
    expect(requestInput).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("description changed") }),
    );
    await (await fresh())(server, changed, args, context);
    await writeFile(path, "servers:\n  shop:\n    default: alow\n");
    await expect(fresh()).rejects.toThrow("Invalid MCP policy");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
