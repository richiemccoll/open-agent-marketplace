import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Agent, type Dispatcher, MockAgent } from "undici";

/** A body as stored in a fixture: UTF-8 text when it decodes cleanly, base64 otherwise. */
export interface RecordedBody {
  encoding: "utf8" | "base64";
  data: string;
}

/** One request/response pair, written as one line of a `fixtures/*.jsonl` file. */
export interface RecordedExchange {
  request: {
    method: string;
    origin: string;
    path: string;
    headers: Record<string, string>;
    body?: RecordedBody;
  };
  response: {
    status: number;
    headers: Record<string, string | string[]>;
    body: RecordedBody;
  };
}

/** Headers whose values never go into a fixture file (fixtures are committed). */
export const DEFAULT_REDACTED_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "openai-api-key",
  "anthropic-api-key",
] as const;

export const REDACTED = "[REDACTED]";

export interface RecordHttpOptions {
  /** Dispatcher that performs the real requests. Default: a new undici `Agent`. */
  dispatcher?: Dispatcher;
  /** Extra header names (case-insensitive) to redact on top of DEFAULT_REDACTED_HEADERS. */
  redactHeaders?: readonly string[];
  /** Keep existing exchanges in the file instead of starting a fresh recording. Default: false. */
  append?: boolean;
}

/**
 * Returns a dispatcher that performs real HTTP requests and appends each completed
 * request/response pair to `file` as JSONL. Use it with undici's `fetch(url, { dispatcher })`
 * or `request(url, { dispatcher })`.
 */
export function recordHttp(file: string, options: RecordHttpOptions = {}): Dispatcher {
  const redact = new Set([...DEFAULT_REDACTED_HEADERS, ...(options.redactHeaders ?? [])].map((h) => h.toLowerCase()));
  mkdirSync(dirname(file), { recursive: true });
  if (!options.append) writeFileSync(file, "");

  const recorder: Dispatcher.DispatcherComposeInterceptor = (dispatch) => (opts, handler) => {
    if (opts.upgrade) return dispatch(opts, handler);

    const requestBody = captureRequestBody(opts.body);
    const request: Omit<RecordedExchange["request"], "body"> = {
      method: opts.method,
      origin: normaliseOrigin(opts.origin),
      path: opts.path,
      headers: redactHeaders(normaliseRequestHeaders(opts.headers), redact),
    };
    let status = 0;
    let responseHeaders: Record<string, string | string[]> = {};
    const chunks: Buffer[] = [];

    return dispatch(
      { ...opts, body: requestBody.body },
      {
        ...forwardHandler(handler),
        onResponseStart(controller, statusCode, headers, statusMessage) {
          status = statusCode;
          responseHeaders = redactHeaders(normaliseResponseHeaders(headers), redact);
          chunks.length = 0;
          return handler.onResponseStart?.(controller, statusCode, headers, statusMessage);
        },
        onResponseData(controller, chunk) {
          chunks.push(chunk);
          return handler.onResponseData?.(controller, chunk);
        },
        onResponseEnd(controller, trailers) {
          const body = requestBody.recorded();
          const exchange: RecordedExchange = {
            request: body ? { ...request, body } : request,
            response: { status, headers: responseHeaders, body: encodeBody(Buffer.concat(chunks)) },
          };
          appendFileSync(file, `${JSON.stringify(exchange)}\n`);
          return handler.onResponseEnd?.(controller, trailers);
        },
      },
    );
  };

  return (options.dispatcher ?? new Agent()).compose(recorder);
}

/** Reads every exchange from a JSONL fixture file, in recording order. */
export function readExchanges(file: string): RecordedExchange[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, i) => {
      try {
        return JSON.parse(line) as RecordedExchange;
      } catch (error) {
        throw new Error(`${file}:${i + 1}: invalid JSON in fixture`, { cause: error });
      }
    });
}

export interface ReplayHttp {
  /** Pass as `dispatcher` to undici `fetch`/`request`. Network access is disabled. */
  dispatcher: MockAgent;
  /** Throws if any recorded exchange was not replayed. */
  assertAllReplayed(): void;
  close(): Promise<void>;
}

/**
 * Serves the exchanges in `file` offline. Each exchange answers exactly one request
 * matching its method, origin, path and body, in recording order. Unmatched requests
 * fail instead of reaching the network.
 */
export function replayHttp(file: string): ReplayHttp {
  const agent = new MockAgent();
  agent.disableNetConnect();

  for (const { request, response } of readExchanges(file)) {
    agent
      .get(request.origin)
      .intercept({
        method: request.method,
        path: request.path,
        ...(request.body ? { body: decodeBody(request.body).toString("utf8") } : {}),
      })
      .reply(response.status, decodeBody(response.body), { headers: response.headers });
  }

  return {
    dispatcher: agent,
    assertAllReplayed: () => agent.assertNoPendingInterceptors(),
    close: () => agent.close(),
  };
}

export function encodeBody(buffer: Buffer): RecordedBody {
  try {
    return { encoding: "utf8", data: new TextDecoder("utf-8", { fatal: true }).decode(buffer) };
  } catch {
    return { encoding: "base64", data: buffer.toString("base64") };
  }
}

export function decodeBody(body: RecordedBody): Buffer {
  return Buffer.from(body.data, body.encoding);
}

const HANDLER_METHODS = [
  "onRequestStart",
  "onRequestUpgrade",
  "onResponseStarted",
  "onResponseStart",
  "onResponseData",
  "onResponseEnd",
  "onResponseError",
  "onBodySent",
  "onRequestSent",
] as const;

/**
 * Copies the handler's callbacks bound to the original object. A plain `{ ...handler }`
 * loses prototype methods when the handler is a class instance, as undici's fetch handler is.
 */
function forwardHandler(handler: Dispatcher.DispatchHandler): Dispatcher.DispatchHandler {
  const forwarded: Record<string, unknown> = {};
  const source = handler as Record<string, unknown>;
  for (const name of HANDLER_METHODS) {
    const method = source[name];
    if (typeof method === "function") forwarded[name] = method.bind(handler);
  }
  return forwarded as Dispatcher.DispatchHandler;
}

interface CapturedBody {
  /** The body to send on: the original, or a pass-through wrapper for streamed bodies. */
  body: NonNullable<Dispatcher.DispatchOptions["body"]> | null;
  /** The recorded form, available once the body has been fully sent. */
  recorded(): RecordedBody | undefined;
}

function captureRequestBody(body: Dispatcher.DispatchOptions["body"]): CapturedBody {
  if (body == null) return { body: null, recorded: () => undefined };
  if (typeof body === "string") return { body, recorded: () => ({ encoding: "utf8", data: body }) };
  if (body instanceof Uint8Array) {
    const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    return { body, recorded: () => encodeBody(bytes) };
  }
  if (Symbol.asyncIterator in body) {
    // undici's fetch sends bodies as async iterables (Readable streams are too): copy each chunk as it passes.
    const source = body as AsyncIterable<string | Uint8Array>;
    const chunks: Buffer[] = [];
    async function* tee() {
      for await (const chunk of source) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
        yield chunk;
      }
    }
    return {
      body: tee() as unknown as NonNullable<Dispatcher.DispatchOptions["body"]>,
      recorded: () => (chunks.length === 0 ? undefined : encodeBody(Buffer.concat(chunks))),
    };
  }
  throw new Error("recordHttp: FormData request bodies cannot be recorded; send a string or bytes instead");
}

function normaliseOrigin(origin: string | URL | undefined): string {
  if (origin === undefined) throw new Error("recordHttp: request has no origin");
  return new URL(origin).origin;
}

function normaliseRequestHeaders(headers: Dispatcher.DispatchOptions["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (name: string, value: unknown) => {
    if (value === undefined || value === null) return;
    const key = name.toLowerCase();
    const text = Array.isArray(value) ? value.join(", ") : String(value);
    out[key] = key in out ? `${out[key]}, ${text}` : text;
  };
  if (headers == null) return out;
  if (Array.isArray(headers)) {
    // Flat [name, value, name, value, ...] form.
    for (let i = 0; i + 1 < headers.length; i += 2) add(String(headers[i]), headers[i + 1]);
  } else if (Symbol.iterator in headers) {
    for (const [name, value] of headers as Iterable<[string, string | string[] | undefined]>) add(name, value);
  } else {
    for (const [name, value] of Object.entries(headers)) add(name, value);
  }
  return out;
}

function normaliseResponseHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) out[name.toLowerCase()] = value;
  }
  return out;
}

function redactHeaders<T extends Record<string, string | string[]>>(headers: T, redact: ReadonlySet<string>): T {
  const out: Record<string, string | string[]> = { ...headers };
  for (const name of Object.keys(out)) {
    if (redact.has(name)) out[name] = REDACTED;
  }
  return out as T;
}
