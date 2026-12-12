import type { Item } from "../items.js";
import type { components } from "../open-responses.gen.js";

// One place that builds a complete ResponseResource, shared by every provider that synthesises
// Open Responses events itself (scripted, Anthropic). Most fields are required-but-nullable in the
// spec, so they're sent as explicit nulls.

export type ResponseResource = components["schemas"]["ResponseResource"];
export type ResponseStatus = "in_progress" | "completed" | "incomplete" | "failed";

export interface ResponseFields {
  id: string;
  model: string;
  status: ResponseStatus;
  output: Item[];
  /** Unix seconds. */
  createdAt: number;
  /** Unix seconds; only set once the response has finished. */
  completedAt?: number | null;
  incompleteDetails?: ResponseResource["incomplete_details"];
  error?: ResponseResource["error"];
}

export function responseResource(fields: ResponseFields): ResponseResource {
  return {
    ...BASE_RESPONSE,
    id: fields.id,
    model: fields.model,
    status: fields.status,
    output: fields.output,
    created_at: fields.createdAt,
    completed_at: fields.completedAt ?? null,
    incomplete_details: fields.incompleteDetails ?? null,
    error: fields.error ?? null,
  };
}

const BASE_RESPONSE = {
  object: "response",
  previous_response_id: null,
  instructions: null,
  tools: [],
  tool_choice: "auto",
  truncation: "disabled",
  parallel_tool_calls: true,
  text: { format: { type: "text" } },
  top_p: 1,
  presence_penalty: 0,
  frequency_penalty: 0,
  top_logprobs: 0,
  temperature: 1,
  reasoning: null,
  usage: null,
  max_output_tokens: null,
  max_tool_calls: null,
  store: false,
  background: false,
  service_tier: "default",
  metadata: {},
  safety_identifier: null,
  prompt_cache_key: null,
} satisfies Omit<
  ResponseResource,
  "id" | "model" | "status" | "output" | "created_at" | "completed_at" | "incomplete_details" | "error"
>;
