/**
 * Server-sent events parsing per the HTML Living Standard, section 9.2.6
 * "Interpreting an event stream": https://html.spec.whatwg.org/multipage/server-sent-events.html
 */

export interface SseEvent {
  /** The `event:` field, or "message" when absent. */
  event: string;
  /** All `data:` lines joined with "\n". */
  data: string;
  /** The last event ID in effect when this event was dispatched ("" if none). */
  lastEventId: string;
  /** The `retry:` value seen in this event's block, if any. */
  retry?: number;
}

/**
 * Incremental parser: feed chunks as they arrive with `push()`, call `end()` when the
 * stream closes. Events are returned as soon as their terminating blank line arrives.
 */
export class SseParser {
  #buffer = "";
  #started = false;
  #pendingCr = false;
  #data = "";
  #hasData = false;
  #eventType = "";
  #lastEventId = "";
  #retry: number | undefined;

  push(chunk: string): SseEvent[] {
    let text = chunk;
    if (!this.#started && text.length > 0) {
      this.#started = true;
      if (text.startsWith("\uFEFF")) text = text.slice(1);
    }
    // A CR at the end of the previous chunk may be the first half of a CRLF.
    if (this.#pendingCr && text.startsWith("\n")) text = text.slice(1);
    this.#pendingCr = false;

    this.#buffer += text;
    const events: SseEvent[] = [];
    const lineEnd = /\r\n|\r|\n/g;
    let start = 0;
    for (let match = lineEnd.exec(this.#buffer); match !== null; match = lineEnd.exec(this.#buffer)) {
      // A lone CR at the very end could still become CRLF: process it but remember it.
      if (match[0] === "\r" && match.index === this.#buffer.length - 1) this.#pendingCr = true;
      const event = this.#processLine(this.#buffer.slice(start, match.index));
      if (event) events.push(event);
      start = match.index + match[0].length;
    }
    this.#buffer = this.#buffer.slice(start);
    return events;
  }

  /** Signals end of stream. Per the spec, an incomplete trailing event is discarded. */
  end(): void {
    this.#buffer = "";
    this.#resetEvent();
  }

  #processLine(line: string): SseEvent | undefined {
    if (line === "") return this.#dispatch();
    if (line.startsWith(":")) return undefined; // comment

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    switch (field) {
      case "event":
        this.#eventType = value;
        break;
      case "data":
        this.#data += `${value}\n`;
        this.#hasData = true;
        break;
      case "id":
        if (!value.includes("\0")) this.#lastEventId = value;
        break;
      case "retry":
        if (/^[0-9]+$/.test(value)) this.#retry = Number(value);
        break;
      default:
        break; // unknown fields are ignored
    }
    return undefined;
  }

  #dispatch(): SseEvent | undefined {
    if (!this.#hasData) {
      this.#resetEvent();
      return undefined;
    }
    const event: SseEvent = {
      event: this.#eventType === "" ? "message" : this.#eventType,
      data: this.#data.endsWith("\n") ? this.#data.slice(0, -1) : this.#data,
      lastEventId: this.#lastEventId,
      ...(this.#retry === undefined ? {} : { retry: this.#retry }),
    };
    this.#resetEvent();
    return event;
  }

  #resetEvent(): void {
    this.#data = "";
    this.#hasData = false;
    this.#eventType = "";
    this.#retry = undefined;
  }
}

/** Parses a complete recorded `text/event-stream` body into events. */
export function parseSse(text: string): SseEvent[] {
  const parser = new SseParser();
  const events = parser.push(text);
  parser.end();
  return events;
}

/** An SSE event whose `data` has been JSON-parsed. */
export interface TypedSseEvent<T> extends Omit<SseEvent, "data"> {
  data: T;
}

/**
 * Parses a recorded stream and JSON-decodes each event's data. Pass a type guard to
 * check the shape; events that fail it throw with their index and event name.
 */
export function parseSseJson<T>(text: string, guard?: (value: unknown) => value is T): TypedSseEvent<T>[] {
  return parseSse(text).map((event, index) => {
    let data: unknown;
    try {
      data = JSON.parse(event.data);
    } catch (error) {
      throw new Error(`SSE event #${index} (${event.event}): data is not JSON`, { cause: error });
    }
    if (guard && !guard(data)) throw new Error(`SSE event #${index} (${event.event}): data failed type guard`);
    return { ...event, data: data as T };
  });
}
