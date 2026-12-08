import { describe, expect, it } from "vitest";
import { parseSse, parseSseJson, SseParser } from "../src/index.js";

describe("parseSse (HTML Living Standard §9.2.6)", () => {
  it("joins multi-line data fields with LF", () => {
    expect(parseSse("data: first\ndata: second\ndata:third\n\n")).toEqual([
      { event: "message", data: "first\nsecond\nthird", lastEventId: "" },
    ]);
  });

  it("ignores comment lines", () => {
    expect(parseSse(": ping\ndata: x\n: another\n\n").map((e) => e.data)).toEqual(["x"]);
    expect(parseSse(": only a comment\n\n")).toEqual([]);
  });

  it("accepts CRLF, CR and LF line endings and strips a leading BOM", () => {
    const expected = ["a", "b", "c"];
    expect(parseSse("data: a\r\n\r\ndata: b\r\rdata: c\n\n").map((e) => e.data)).toEqual(expected);
    expect(parseSse("\uFEFFdata: a\n\n").map((e) => e.data)).toEqual(["a"]);
  });

  it("removes only one leading space from a value", () => {
    expect(parseSse("data:  two spaces\n\n")[0]?.data).toBe(" two spaces");
  });

  it("treats a field with no colon as an empty value", () => {
    expect(parseSse("data\ndata\n\n")[0]?.data).toBe("\n");
    expect(parseSse("data\n\n")[0]?.data).toBe("");
  });

  it("sets event type, persists the last event id and ids containing NUL are ignored", () => {
    const events = parseSse("event: delta\nid: 7\ndata: a\n\ndata: b\n\nid: bad\0id\ndata: c\n\nid\ndata: d\n\n");
    expect(events).toEqual([
      { event: "delta", data: "a", lastEventId: "7" },
      { event: "message", data: "b", lastEventId: "7" },
      { event: "message", data: "c", lastEventId: "7" },
      { event: "message", data: "d", lastEventId: "" },
    ]);
  });

  it("accepts only ASCII-digit retry values and ignores unknown fields", () => {
    expect(parseSse("retry: 3000\nfoo: bar\ndata: a\n\nretry: 10s\ndata: b\n\n")).toEqual([
      { event: "message", data: "a", lastEventId: "", retry: 3000 },
      { event: "message", data: "b", lastEventId: "" },
    ]);
  });

  it("does not dispatch blocks without data, or an unterminated final event", () => {
    expect(parseSse("event: ping\n\ndata: done\n\ndata: cut off")).toEqual([
      { event: "message", data: "done", lastEventId: "" },
    ]);
  });
});

describe("SseParser (incremental)", () => {
  it("emits events as chunks arrive, including a CRLF split across chunks", () => {
    const parser = new SseParser();
    const seen = [
      ...parser.push("data: he"),
      ...parser.push("llo\r"),
      ...parser.push("\n\r"),
      ...parser.push("\ndata: next\n"),
      ...parser.push("\n"),
    ];
    expect(seen.map((e) => e.data)).toEqual(["hello", "next"]);
  });
});

describe("parseSseJson", () => {
  const isDelta = (v: unknown): v is { text: string } =>
    typeof v === "object" && v !== null && typeof (v as { text?: unknown }).text === "string";

  it("JSON-decodes data into typed events", () => {
    const [event] = parseSseJson('event: delta\ndata: {"text":"hi"}\n\n', isDelta);
    expect(event?.data.text).toBe("hi");
  });

  it("reports which event failed", () => {
    expect(() => parseSseJson("data: {}\n\ndata: nope\n\n")).toThrow("SSE event #1 (message): data is not JSON");
    expect(() => parseSseJson("data: {}\n\n", isDelta)).toThrow("SSE event #0 (message): data failed type guard");
  });
});
