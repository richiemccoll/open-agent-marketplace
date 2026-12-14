import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScriptedProvider, type ModelRequest } from "@oam/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../agent.js";
import { createToolRegistry } from "../tools.js";
import { discoverSkills, SkillFormatError } from "./catalog.js";

let root: string;
let dir: string;
const name = "compare-offers";
const meta = "name: compare-offers\ndescription: Compare delivered prices.";
async function skill(fields = meta, body = "Body marker") {
  await writeFile(join(dir, "SKILL.md"), `---\n${fields}\n---\n${body}`);
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oam-skills-"));
  dir = join(root, name);
  await mkdir(dir);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("skill discovery", () => {
  it("allows missing roots and skips folders without SKILL.md", async () => {
    expect((await discoverSkills(join(root, "missing"))).metadata).toEqual([]);
    expect((await discoverSkills(root)).metadata).toEqual([]);
  });
  it.each(["UPPER", "foo_bar", "-lead", "trail-", "two--parts", "é", "a".repeat(65), "mismatch", ""])(
    "rejects invalid or mismatched name %s",
    async (bad) => {
      if (bad && bad !== "mismatch") {
        dir = join(root, bad);
        await mkdir(dir);
      }
      await skill(`name: "${bad}"\ndescription: ok`);
      await expect(discoverSkills(root)).rejects.toThrow(/name.*agentskills.io\/specification/);
    },
  );
  it.each([
    "name: compare-offers",
    "description: test",
    `${meta}\nname: duplicate`,
    `${meta}\nbroken: [`,
    "name: compare-offers\ndescription: 42",
    "name: compare-offers\ndescription: '  '",
    `name: compare-offers\ndescription: ${"x".repeat(1025)}`,
  ])("rejects invalid frontmatter %#", async (fields) => {
    await skill(fields);
    await expect(discoverSkills(root)).rejects.toBeInstanceOf(SkillFormatError);
  });
  it("preserves an indented delimiter in a YAML block scalar and a horizontal rule in the body", async () => {
    await skill("name: compare-offers\ndescription: |-\n  Compare\n  ---\n  prices", "First\n\n---\n\nLast");
    const skills = await discoverSkills(root);
    expect(skills.metadata).toEqual([{ name, description: "Compare\n---\nprices" }]);
    const tool = createToolRegistry(skills.createTools()).get("activate_skill");
    expect(await tool?.execute({ name }, { callId: "test", signal: new AbortController().signal })).toBe(
      "First\n\n---\n\nLast",
    );
  });

  it("requires a closing delimiter line", async () => {
    await writeFile(join(dir, "SKILL.md"), `---\n${meta}\n`);
    await expect(discoverSkills(root)).rejects.toThrow(/SKILL.md.*agentskills.io/);
  });
  it("counts Unicode code points and accepts a 64-character directory name", async () => {
    const long = "a".repeat(64);
    dir = join(root, long);
    await mkdir(dir);
    await skill(`name: ${long}\ndescription: ${"😀".repeat(1024)}`);
    expect((await discoverSkills(root)).metadata[0]?.name).toBe(long);
  });
  it("handles CRLF and inline --- in quoted YAML, ignores extra keys and logs allowed-tools only", async () => {
    const log = vi.fn();
    await skill(
      'name: compare-offers\r\ndescription: "Compare --- offers"\r\nextra: hidden\r\nallowed-tools: Read Bash(git:*)',
    );
    const catalog = await discoverSkills(root, log);
    expect(catalog.metadata).toEqual([{ name, description: "Compare --- offers" }]);
    expect(log).toHaveBeenCalledWith(name, ["Read", "Bash(git:*)"]);
    expect(catalog.createTools().map((t) => t.name)).toEqual(["activate_skill", "read_skill_file"]);
  });
});

describe("progressive disclosure", () => {
  it("sends metadata in instructions on every step, loading the current body only on activation", async () => {
    await skill(`${meta}\nextra: hidden`, "old body");
    const skills = await discoverSkills(root);
    await skill(`${meta}\nextra: hidden`, "new body");
    const requests: ModelRequest[] = [];
    const script = createScriptedProvider({
      turns: [{ function_calls: [{ name: "activate_skill", arguments: { name } }] }, { text: "ok" }],
    });
    const provider = {
      stream(request: ModelRequest) {
        requests.push(request);
        return script.stream(request);
      },
    };
    for await (const _event of runAgent({ skills, provider, tools: createToolRegistry([]), input: "Compare" })) {
      /* drain */
    }
    expect(requests).toHaveLength(2);
    expect(requests[0]?.instructions).toContain(name);
    expect(requests[0]?.instructions).toContain("Compare delivered prices.");
    expect(requests[1]?.instructions).toBe(requests[0]?.instructions);
    expect(JSON.stringify(requests[0])).not.toMatch(/hidden|old body|new body|SKILL.md/);
    expect(requests[1]?.input).toContainEqual(
      expect.objectContaining({ type: "function_call_output", output: "new body" }),
    );
  });

  it("requires activation, confines file access and treats scripts as text", async () => {
    await skill();
    await mkdir(join(dir, "scripts"));
    await writeFile(join(dir, "scripts", "example.js"), "throw new Error('never execute');");
    await writeFile(join(root, "outside"), "private");
    await symlink(join(root, "outside"), join(dir, "link"));
    await symlink(root, join(dir, "escape"));
    const skills = await discoverSkills(root);
    const tools = createToolRegistry(skills.createTools());
    const ctx = { callId: "test", signal: new AbortController().signal };
    const activate = tools.get("activate_skill");
    const read = async (relativePath: string) => tools.get("read_skill_file")?.execute({ name, relativePath }, ctx);
    await expect(read("scripts/example.js")).rejects.toThrow(/activate/i);
    await expect(activate?.execute({ name: "../outside" }, ctx)).rejects.toThrow(/unknown/i);
    await activate?.execute({ name }, ctx);
    expect(await read("scripts/example.js")).toBe("throw new Error('never execute');");
    for (const path of [
      "../outside",
      "scripts/../../outside",
      "..\\outside",
      "/etc/passwd",
      "C:\\outside",
      "link",
      "escape/outside",
    ]) {
      await expect(read(path)).rejects.toThrow(/path/i);
    }
    const fresh = createToolRegistry(skills.createTools());
    await expect(
      fresh.get("read_skill_file")?.execute({ name, relativePath: "scripts/example.js" }, ctx),
    ).rejects.toThrow(/activate/i);
  });
  it("rejects a linked manifest outside its skill", async () => {
    await writeFile(join(root, "outside"), "private");
    await symlink(join(root, "outside"), join(dir, "SKILL.md"));
    await expect(discoverSkills(root)).rejects.toThrow(/path/i);
  });
});
