import { readFileSync } from "node:fs";

import { parse } from "yaml";

import { configuredProviderId, providerRegistry } from "./providers/registry.js";
import { CUSTOM_EFFORTS, customEndpointOptions, validateCustomOpenAICompatibleBaseUrl } from "./providers/custom-endpoint.js";
import type { CustomEndpointOptions, ProviderEffort } from "./providers/types.js";

const PROVIDER_EFFORTS: readonly ProviderEffort[] = [
  "off",
  "on",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export interface PilotModelConfig {
  readonly provider: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly reasoningEffort: string;
  readonly customOptions?: CustomEndpointOptions;
  apiKeyForRuntime(): string;
  toJSON(): Record<string, unknown>;
}

interface RawProviderConfig {
  api_key?: unknown;
  base_url?: unknown;
  api_family?: unknown;
  output_token_field?: unknown;
  allow_lan_http?: unknown;
  no_auth?: unknown;
  timeout?: unknown;
  models?: Record<string, unknown>;
  request_options?: Record<string, { reasoning_effort?: unknown }>;
}

interface RawConfig {
  llm?: {
    active_provider?: unknown;
    providers?: Record<string, RawProviderConfig>;
  };
}

interface OpenCodeAuthEntry {
  type?: unknown;
  key?: unknown;
}

interface LoadPilotConfigOptions {
  apiKeyOverride?: string;
  legacyDeepSeek?: boolean;
  openCodeAuthPath?: string;
}

class LoadedPilotModelConfig implements PilotModelConfig {
  public constructor(
    public readonly provider: string,
    public readonly model: string,
    public readonly baseUrl: string,
    public readonly timeoutMs: number,
    public readonly reasoningEffort: ProviderEffort,
    private readonly apiKey: string,
    public readonly customOptions?: CustomEndpointOptions,
  ) {}

  public apiKeyForRuntime(): string {
    return this.apiKey;
  }

  public toJSON(): Record<string, unknown> {
    return {
      provider: this.provider,
      model: this.model,
      baseUrl: this.baseUrl,
      timeoutMs: this.timeoutMs,
      reasoningEffort: this.reasoningEffort,
      apiKeyConfigured: this.apiKey.length > 0,
      ...this.customOptions,
    };
  }
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function requireReasoningEffort(value: unknown, label: string): ProviderEffort {
  const effort = requireText(value, label);
  if (!PROVIDER_EFFORTS.includes(effort as ProviderEffort)) {
    throw new Error(`${label} must be a supported reasoning effort`);
  }
  return effort as ProviderEffort;
}

export function loadPilotConfig(
  configPath: string,
  role: string,
  options: LoadPilotConfigOptions = {},
): PilotModelConfig {
  const raw = parse(readFileSync(configPath, "utf8")) as RawConfig;
  const provider = requireText(raw.llm?.active_provider, "llm.active_provider");
  const providerConfig = raw.llm?.providers?.[provider];
  if (providerConfig === undefined) {
    throw new Error(`missing llm.providers.${provider}`);
  }

  const timeoutSeconds = Number(providerConfig.timeout ?? 1800);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new Error(`llm.providers.${provider}.timeout must be positive`);
  }

  const runtimeProvider = options.legacyDeepSeek ? "deepseek" : provider;
  const providerId = configuredProviderId(runtimeProvider);
  const custom = customEndpointOptions(providerId, {
    apiFamily: providerConfig.api_family, outputTokenField: providerConfig.output_token_field,
    allowLanHttp: providerConfig.allow_lan_http, noAuth: providerConfig.no_auth,
  });
  const baseUrl = requireText(providerConfig.base_url, `llm.providers.${provider}.base_url`);
  validateCustomOpenAICompatibleBaseUrl(baseUrl, custom);
  const efforts = providerRegistry.get(providerId).capabilities.efforts;
  const defaultEffort = efforts.includes("high") ? "high" : efforts.includes("on") ? "on" : "off";
  const effort = requireReasoningEffort(providerConfig.request_options?.[role]?.reasoning_effort ?? defaultEffort,
    `request_options.${role}.reasoning_effort`);
  if (providerId === "openai-compatible" && effort !== "off" && !CUSTOM_EFFORTS.includes(effort)) {
    throw new TypeError(`Unsupported custom reasoning effort: ${effort}`);
  }
  return new LoadedPilotModelConfig(
    runtimeProvider,
    requireText(providerConfig.models?.[role], `model role ${role}`),
    baseUrl,
    timeoutSeconds * 1000,
    effort,
    custom.noAuth ? "" : options.apiKeyOverride !== undefined ? requireText(options.apiKeyOverride, "apiKeyOverride")
      : options.openCodeAuthPath ? loadOpenCodeApiKey(options.openCodeAuthPath, provider)
      : requireText(providerConfig.api_key, `llm.providers.${provider}.api_key`),
    Object.keys(custom).length ? custom : undefined,
  );
}

/**
 * Return a runtime-only config projection with a different reasoning effort.
 * The original configuration remains unchanged and the API key stays private
 * to the returned object just as it does for a configuration loaded from disk.
 */
export function withReasoningEffort(
  config: PilotModelConfig,
  reasoningEffort: string,
): PilotModelConfig {
  return new LoadedPilotModelConfig(
    config.provider,
    config.model,
    config.baseUrl,
    config.timeoutMs,
    requireReasoningEffort(reasoningEffort, "reasoningEffort"),
    config.apiKeyForRuntime(),
    config.customOptions,
  );
}

export function loadOpenCodeApiKey(
  authPath: string,
  provider: string,
): string {
  const raw = JSON.parse(readFileSync(authPath, "utf8")) as Record<
    string,
    OpenCodeAuthEntry | undefined
  >;
  const entry = raw[provider];
  if (entry === undefined || (entry.type !== "api" && entry.type !== "api_key")) {
    throw new Error(`OpenCode auth has no API credential for provider: ${provider}`);
  }
  return requireText(entry.key, `OpenCode auth credential for ${provider}`);
}
