import type { ModelProvider } from "./provider.js";
import { createOpenResponsesProvider } from "./providers/open-responses-http.js";
import { createScriptedProvider, type Script } from "./providers/scripted.js";

/**
 * Which model to talk to. Chosen by an explicit `provider` field, never inferred from which
 * settings happen to be present, and never falling back to `scripted`.
 */
export type ProviderConfig =
  | { provider: "scripted"; script: Script }
  | { provider: "openresponses"; baseUrl: string; model: string; apiKey?: string };

export class ProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderConfigError";
  }
}

/**
 * Builds the provider for `config`. Call it once at the entry point (CLI or app). The config is
 * checked at runtime too, because it usually comes from flags and environment variables.
 */
export function createProvider(config: ProviderConfig): ModelProvider {
  // Read it loosely: at runtime any field may be missing or have the wrong type.
  const loose = config as Record<string, unknown>;
  const provider = loose.provider;
  switch (provider) {
    case "scripted":
      if (typeof loose.script !== "object" || loose.script === null) {
        throw new ProviderConfigError("The scripted provider needs a script");
      }
      return createScriptedProvider(loose.script as Script);

    case "openresponses": {
      const { baseUrl, model, apiKey } = loose;
      if (!isHttpUrl(baseUrl)) {
        throw new ProviderConfigError("The openresponses provider needs a baseUrl starting with http:// or https://");
      }
      if (typeof model !== "string" || model === "") {
        throw new ProviderConfigError("The openresponses provider needs a model");
      }
      return createOpenResponsesProvider({
        baseUrl,
        model,
        ...(typeof apiKey === "string" && apiKey ? { apiKey } : {}),
      });
    }

    default:
      throw new ProviderConfigError(
        provider === undefined
          ? 'Missing provider: set it to "scripted" or "openresponses"'
          : `Unknown provider ${JSON.stringify(provider)}: expected "scripted" or "openresponses"`,
      );
  }
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}
