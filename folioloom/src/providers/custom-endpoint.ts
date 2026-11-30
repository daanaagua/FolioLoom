import type { CustomEndpointOptions, ProviderEffort } from "./types.js";

export const CUSTOM_EFFORTS: readonly ProviderEffort[] = ["minimal", "low", "medium", "high", "xhigh"];
export const CUSTOM_OPTION_KEYS = ["apiFamily", "outputTokenField", "allowLanHttp", "noAuth"] as const;

export function customEndpointOptions(providerId: string, input: {
  [Key in keyof CustomEndpointOptions]?: unknown;
}): CustomEndpointOptions {
  const { apiFamily, outputTokenField, allowLanHttp, noAuth } = input;
  if (providerId !== "openai-compatible" && CUSTOM_OPTION_KEYS.some(key => input[key] !== undefined)) {
    throw new TypeError("Custom endpoint options require the custom OpenAI-compatible provider");
  }
  if (apiFamily !== undefined && apiFamily !== "openai-chat" && apiFamily !== "openai-responses") {
    throw new TypeError("Unsupported custom API family");
  }
  if (outputTokenField !== undefined && outputTokenField !== "max_tokens"
    && outputTokenField !== "max_completion_tokens" && outputTokenField !== "max_output_tokens") {
    throw new TypeError("Unsupported output token field");
  }
  if (outputTokenField !== undefined && ((apiFamily === "openai-responses") !== (outputTokenField === "max_output_tokens"))) {
    throw new TypeError("Output token field does not match the selected API family");
  }
  if ((allowLanHttp !== undefined && typeof allowLanHttp !== "boolean")
    || (noAuth !== undefined && typeof noAuth !== "boolean")) {
    throw new TypeError("allowLanHttp and noAuth must be booleans");
  }
  return {
    ...(apiFamily === undefined ? {} : { apiFamily }),
    ...(outputTokenField === undefined ? {} : { outputTokenField }),
    ...(allowLanHttp === undefined ? {} : { allowLanHttp }),
    ...(noAuth === undefined ? {} : { noAuth }),
  };
}

export function validateCustomOpenAICompatibleBaseUrl(value: string, options: CustomEndpointOptions = {}): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new TypeError("custom provider base URL must be an absolute URL"); }
  if (url.username || url.password || /[?#]/u.test(url.href)) {
    throw new TypeError("custom provider base URL must not include credentials, query parameters, or a fragment");
  }
  const host = url.hostname.replace(/\.$/u, "");
  const loopback = host === "localhost" || host === "[::1]" || /^127(?:\.\d+){3}$/u.test(host);
  const lan = host.endsWith(".local") || /^(?:10\.\d+|172\.(?:1[6-9]|2\d|3[01])|192\.168)(?:\.\d+){2}$/u.test(host);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (loopback || (lan && options.allowLanHttp === true)))) {
    throw new TypeError("custom provider base URL requires HTTPS, loopback HTTP, or explicitly enabled LAN HTTP");
  }
  if (options.noAuth === true && !loopback && !lan) {
    throw new TypeError("Unauthenticated custom endpoints must use a local address");
  }
  return url.href.replace(/\/+$/u, "");
}

export function endpointCredential(options: CustomEndpointOptions, credential: string): string {
  if (options.noAuth === true) return "";
  if (typeof credential !== "string" || !credential.trim()) throw new TypeError("provider credential must be a non-empty string");
  return credential;
}

export function authorizationHeaders(credential: string): Record<string, string> {
  return credential ? { Authorization: `Bearer ${credential}` } : {};
}
