import type {
  FetchLike,
  ModelOption,
  ModelProfile,
  ProviderDefinition,
  ProviderId,
  ResolvedProviderProfile,
  SecretCredential,
} from "./types.js";
import {
  PROVIDER_PRESETS,
  isCurrentDeepSeekModelId,
  isWellFormedModelId,
} from "./presets.js";
import { providerFetch, providerNetworkError } from "./network.js";
import { authorizationHeaders, CUSTOM_EFFORTS, customEndpointOptions, endpointCredential, validateCustomOpenAICompatibleBaseUrl } from "./custom-endpoint.js";
export { validateCustomOpenAICompatibleBaseUrl } from "./custom-endpoint.js";
export { toInternalThinking, toProviderEffort } from "./effort.js";

const MAX_DISCOVERED_MODELS = 500;

function requireText(value: string, label: string): string {
  const text = value.trim();
  if (text.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return text;
}

function normalizeBaseUrl(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function uniqueSortedModelIds(value: unknown): string[] {
  if (typeof value !== "object" || value === null || !Array.isArray((value as { data?: unknown }).data)) {
    throw new TypeError("model discovery response must contain a data array");
  }
  const ids = (value as { data: unknown[] }).data
    .map((item) => typeof item === "object" && item !== null ? (item as { id?: unknown }).id : undefined)
    .filter((id): id is string => typeof id === "string")
    .map((id) => id.trim())
    .filter(isWellFormedModelId);
  return [...new Set(ids)].sort((left, right) => left.localeCompare(right)).slice(0, MAX_DISCOVERED_MODELS);
}

function modelsEndpoint(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}/models`;
}

export interface DiscoverModelsRequest {
  profile: ModelProfile;
  credential: SecretCredential;
  fetch?: FetchLike;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Attempt /models even for providers whose built-in catalogue is curated. */
  forceLive?: boolean;
}

/** CLI configuration permits named OpenAI-compatible endpoints as well as built-in presets. */
export function configuredProviderId(name: string): ProviderId {
  return providerRegistry.list().find(p => p.id === name)?.id ?? "openai-compatible";
}

export class ProviderModelConfigurationError extends Error {
  readonly code: "DEEPSEEK_MODEL_RETIRED";

  constructor(
    code: "DEEPSEEK_MODEL_RETIRED",
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "ProviderModelConfigurationError";
    this.code = code;
  }
}

export class ProviderRegistry {
  readonly #definitions: readonly ProviderDefinition[];
  readonly #byId: ReadonlyMap<ProviderId, ProviderDefinition>;

  constructor(definitions: readonly ProviderDefinition[] = PROVIDER_PRESETS) {
    const copy = definitions.map((definition) => Object.freeze({
      ...definition,
      fallbackModels: Object.freeze([...definition.fallbackModels]),
      capabilities: Object.freeze({
        ...definition.capabilities,
        efforts: Object.freeze([...definition.capabilities.efforts]),
      }),
    }));
    if (copy.length === 0 || new Set(copy.map((item) => item.id)).size !== copy.length) {
      throw new TypeError("provider definitions must have unique ids");
    }
    this.#definitions = Object.freeze(copy);
    this.#byId = new Map(copy.map((definition) => [definition.id, definition]));
  }

  list(): readonly ProviderDefinition[] {
    return this.#definitions;
  }

  get(providerId: ProviderId): ProviderDefinition {
    const definition = this.#byId.get(providerId);
    if (definition === undefined) {
      throw new TypeError(`unsupported provider: ${providerId}`);
    }
    return definition;
  }

  resolve(profile: ModelProfile): ResolvedProviderProfile {
    let definition = this.get(profile.providerId);
    const options = customEndpointOptions(profile.providerId, profile);
    const modelId = requireText(profile.modelId, "modelId");
    if (!isWellFormedModelId(modelId)) throw new TypeError("modelId is invalid");
    if (definition.id === "deepseek" && !isCurrentDeepSeekModelId(modelId)) {
      throw new ProviderModelConfigurationError(
        "DEEPSEEK_MODEL_RETIRED",
        "DeepSeek 已停用该模型路由，新任务请选择 deepseek-flash；旧任务兼容 deepseek-v4-flash 或 deepseek-v4-pro",
      );
    }
    const reasoningEffort = profile.reasoningEffort;
    if (definition.id === "openai-compatible") {
      const apiFamily = options.apiFamily ?? definition.apiFamily;
      const efforts = reasoningEffort !== undefined && CUSTOM_EFFORTS.includes(reasoningEffort) ? [reasoningEffort] : [];
      definition = { ...definition, apiFamily, capabilities: { ...definition.capabilities,
        efforts, reasoning: efforts.length > 0, ...(efforts.length ? { thinkingFormat: "openai" as const } : {}),
        outputTokenField: options.outputTokenField ?? (apiFamily === "openai-responses" ? "max_output_tokens" : definition.capabilities.outputTokenField),
      } };
    }
    if (reasoningEffort !== undefined && !definition.capabilities.efforts.includes(reasoningEffort)) {
      throw new TypeError(`provider ${definition.id} does not support reasoning effort: ${reasoningEffort}`);
    }
    const baseUrl = definition.allowCustomBaseUrl
      ? validateCustomOpenAICompatibleBaseUrl(profile.customBaseUrl ?? "", options)
      : definition.defaultBaseUrl;
    return {
      definition,
      baseUrl,
      profile: {
        providerId: profile.providerId,
        modelId,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(definition.allowCustomBaseUrl ? { customBaseUrl: baseUrl } : {}),
        ...options,
      },
    };
  }

  async discoverModels(request: DiscoverModelsRequest): Promise<readonly ModelOption[]> {
    request.signal?.throwIfAborted();
    // Discovery must not depend on a previously selected model still existing.
    const definition = this.get(request.profile.providerId);
    const options = customEndpointOptions(definition.id, request.profile);
    const baseUrl = definition.allowCustomBaseUrl
      ? validateCustomOpenAICompatibleBaseUrl(request.profile.customBaseUrl ?? "", options)
      : definition.defaultBaseUrl;
    const credential = endpointCredential(options, request.credential);
    const fallback = definition.fallbackModels.map((id) => ({ id, source: "fallback" as const }));
    if (definition.modelDiscovery === "curated" && !request.forceLive) {
      return fallback;
    }
    const timeoutMs = request.timeoutMs ?? 8000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30_000) {
      throw new TypeError("model discovery timeout must be between 0 and 30000 ms");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = request.signal === undefined ? controller.signal
      : AbortSignal.any([request.signal, controller.signal]);
    const fetcher = request.fetch ?? providerFetch;
    try {
      const response = await fetcher(modelsEndpoint(baseUrl), {
        method: "GET",
        headers: authorizationHeaders(credential),
        ...(definition.allowCustomBaseUrl ? { redirect: "error" } : {}),
        signal,
      });
      if (!response.ok) {
        throw new Error(`model discovery failed with ${response.status}`);
      }
      return uniqueSortedModelIds(await response.json())
        .filter((id) => definition.id !== "deepseek" || isCurrentDeepSeekModelId(id))
        .filter((id) => !credential || !id.includes(credential))
        .map((id) => ({ id, source: "live" as const }));
    } catch (error) {
      request.signal?.throwIfAborted();
      const failure = providerNetworkError(error);
      if (failure) throw failure;
      if (fallback.length === 0) throw new Error("MODEL_DISCOVERY_UNAVAILABLE");
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  }
}

export const providerRegistry = new ProviderRegistry();
