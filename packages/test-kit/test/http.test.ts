import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetch, request } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { parseSse, REDACTED, readExchanges, recordHttp, replayHttp } from "../src/index.js";
import { SSE_BODY, startEchoServer } from "./echo-server.js";

const fixtureFile = () => join(mkdtempSync(join(tmpdir(), "test-kit-")), "fixtures", "echo.jsonl");
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** The same three calls, run once live (recording) and once offline (replay). */
async function scenario(dispatcher: import("undici").Dispatcher, origin: string) {
  const post = await fetch(`${origin}/echo?x=1`, {
    dispatcher,
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer secret-token" },
    body: JSON.stringify({ hello: "world" }),
  });
  const binary = await request(`${origin}/binary`, { dispatcher });
  const events = await fetch(`${origin}/events`, { dispatcher });
  return {
    post: { status: post.status, type: post.headers.get("content-type"), body: await post.json() },
    binary: { status: binary.statusCode, bytes: [...new Uint8Array(await binary.body.arrayBuffer())] },
    events: { type: events.headers.get("content-type"), body: await events.text() },
  };
}

describe("recordHttp / replayHttp", () => {
  it("records traffic once and replays it offline with identical results", async () => {
    const file = fixtureFile();
    const { app, origin } = await startEchoServer();
    const live = await scenario(recordHttp(file), origin);
    await app.close(); // from here on, the server is gone

    const replay = replayHttp(file);
    cleanups.push(() => replay.close());
    const offline = await scenario(replay.dispatcher, origin);

    expect(offline).toEqual(live);
    expect(live.post.body).toEqual({ method: "POST", query: { x: "1" }, body: { hello: "world" } });
    expect(live.binary.bytes).toEqual([0, 255, 128, 1]);
    expect(parseSse(offline.events.body).map((e) => e.data)).toEqual(['{"text":"hel\nlo"}', "plain"]);
    replay.assertAllReplayed();
  });

  it("writes one JSONL line per exchange with secrets redacted and binary as base64", async () => {
    const file = fixtureFile();
    const { app, origin } = await startEchoServer();
    cleanups.push(() => app.close());
    await scenario(recordHttp(file), origin);

    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(readFileSync(file, "utf8")).not.toContain("secret-token");

    const [post, binary, events] = readExchanges(file);
    expect(post?.request).toMatchObject({ method: "POST", origin, path: "/echo?x=1" });
    expect(post?.request.headers.authorization).toBe(REDACTED);
    expect(post?.request.body).toEqual({ encoding: "utf8", data: '{"hello":"world"}' });
    expect(binary?.response.body).toEqual({
      encoding: "base64",
      data: Buffer.from([0, 255, 128, 1]).toString("base64"),
    });
    expect(events?.response.body.data).toBe(SSE_BODY);
  });

  it("fails an unrecorded request instead of reaching the network", async () => {
    const file = fixtureFile();
    const { app, origin } = await startEchoServer();
    cleanups.push(() => app.close());
    await fetch(`${origin}/echo`, { dispatcher: recordHttp(file) }).then((r) => r.text());

    const replay = replayHttp(file);
    cleanups.push(() => replay.close());
    // The server is still running, so this only fails because replay disables the network.
    await expect(fetch(`${origin}/binary`, { dispatcher: replay.dispatcher })).rejects.toThrow();
  });
});
