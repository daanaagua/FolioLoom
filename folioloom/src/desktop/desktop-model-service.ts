import type { CustomEndpointOptions, ProviderEffort, ProviderId } from "../providers/types.js";
import { customEndpointOptions, validateCustomOpenAICompatibleBaseUrl } from "../providers/custom-endpoint.js";
import { isCurrentDeepSeekModelId } from "../providers/presets.js";
import {
  DesktopCredentialStore,
  type DesktopCredentialReadResult,
  type DesktopCredentialStoreSnapshot,
} from "./desktop-credential-store.js";
import {
  DesktopPreferences,
  type DesktopModelPreference,
  type DesktopProbePreference,
  type DesktopProbeStatus,
} from "./desktop-preferences.js";

export interface DesktopRegisteredProvider {
  id: ProviderId;
  displayName: string;
  keyPlaceholder?: string;
  efforts?: readonly ProviderEffort[];
  fallbackModelIds?: readonly string[];
  allowManualModel?: boolean;
  allowCustomBaseUrl?: boolean;
}

export interface DesktopProviderSummary extends DesktopRegisteredProvider {
  keyPlaceholder: string;
  efforts: readonly ProviderEffort[];
  fallbackModelIds: readonly string[];
  allowManualModel: boolean;
  allowCustomBaseUrl: boolean;
  credentialStatus: DesktopCredentialReadResult["status"];
  credentialPersistence?: "encrypted" | "session";
}

export interface DesktopModelOption {
  id: string;
  displayName: string;
  source?: "live" | "fallback";
}

export interface DesktopRegistryModelOption {
  id: string;
  displayName?: string;
  source?: "live" | "fallback";
}

export interface DesktopCapabilityReport {
  status: DesktopProbeStatus;
  code?: string;
  message: string;
  retryable: boolean;
}

/**
 * A small adapter boundary: the service never reaches into a raw provider
 * runtime or exposes its credential. The IPC/main composition layer supplies
 * this registry after it has chosen the trusted provider implementation.
 */
export interface DesktopProviderRegistry {
  listProviders(): readonly DesktopRegisteredProvider[];
  discoverModels(
    request: Omit<DesktopDiscoverModelsRequest, "apiKey">,
    credential: string,
  ): Promise<readonly DesktopRegistryModelOption[]>;
  probe(profile: DesktopModelPreference, credential: string): Promise<DesktopCapabilityReport>;
}

export interface DesktopDiscoverModelsRequest extends CustomEndpointOptions {
  providerId: ProviderId;
  customBaseUrl?: string;
  apiKey?: string;
}

export interface DesktopTestModelRequest extends DesktopModelPreference {
  apiKey?: string;
}

export interface DesktopProbeSummary extends DesktopProbePreference {
  checkedAt: string;
  providerId: ProviderId;
  modelId: string;
}

export interface DesktopModelTestResult {
  report: DesktopProbeSummary;
  snapshot: DesktopModelServiceSnapshot;
}

export interface DesktopModelServiceSnapshot {
  providers: readonly DesktopProviderSummary[];
  activeModelProfile?: DesktopModelPreference;
  latestProbe?: DesktopProbePreference;
  credentialStore: DesktopCredentialStoreSnapshot;
}

export interface DesktopModelServiceOptions {
  providers: DesktopProviderRegistry;
  preferences: DesktopPreferences;
  credentials: DesktopCredentialStore;
  now?: () => string;
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return normalized;
}

function endpointFrom(request: DesktopDiscoverModelsRequest): Omit<DesktopDiscoverModelsRequest, "apiKey"> {
  const providerId = requiredText(request.providerId, "providerId") as ProviderId;
  const options = customEndpointOptions(providerId, request);
  if (providerId === "openai-compatible") return { providerId, ...options,
    customBaseUrl: validateCustomOpenAICompatibleBaseUrl(request.customBaseUrl ?? "", options) };
  if (request.customBaseUrl !== undefined) throw new TypeError("此服务商不支持自定义接口地址。");
  return { providerId };
}

function profileFrom(request: DesktopTestModelRequest): DesktopModelPreference {
  const modelId = requiredText(request.modelId, "modelId");
  const reasoningEffort = request.reasoningEffort === undefined
    ? undefined
    : requiredText(request.reasoningEffort, "reasoningEffort") as ProviderEffort;
  return {
    ...endpointFrom(request),
    modelId,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
}

function redactSecret(message: string, credential: string): string {
  let redacted = message;
  if (credential.length > 0) {
    redacted = redacted.split(credential).join("[已隐藏]");
  }
  return redacted
    .replace(/(authorization|api[ _-]?key|token)\s*[:=]\s*(?:bearer\s+)?[^\s,;]+/gi, "$1=[已隐藏]")
    .replace(/([?&](?:api[ _-]?key|key|token)=)[^&\s]+/gi, "$1[已隐藏]");
}

function probeSummary(
  report: DesktopCapabilityReport,
  credential: string,
  checkedAt: string,
  profile: DesktopModelPreference,
): DesktopProbeSummary {
  return {
    status: report.status,
    providerId: profile.providerId,
    modelId: profile.modelId,
    ...(profile.customBaseUrl ? { customBaseUrl: profile.customBaseUrl } : {}),
    ...(report.code === undefined ? {} : { code: report.code }),
    message: redactSecret(report.message, credential),
    retryable: report.retryable,
    checkedAt,
  };
}

function failedProbeSummary(checkedAt: string, profile: DesktopModelPreference): DesktopProbeSummary {
  return {
    status: "failed",
    providerId: profile.providerId,
    modelId: profile.modelId,
    ...(profile.customBaseUrl ? { customBaseUrl: profile.customBaseUrl } : {}),
    code: "PROBE_FAILED",
    message: "模型连通性测试失败，请检查设置后重试。",
    retryable: true,
    checkedAt,
  };
}

/**
 * Coordinates model discovery, a one-off capability test, and secret-safe
 * persistence. All public return values are deliberately JSON-safe DTOs.
 */
export class DesktopModelService {
  readonly #providers: DesktopProviderRegistry;
  readonly #preferences: DesktopPreferences;
  readonly #credentials: DesktopCredentialStore;
  readonly #now: () => string;

  constructor(options: DesktopModelServiceOptions) {
    this.#providers = options.providers;
    this.#preferences = options.preferences;
    this.#credentials = options.credentials;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#credentials.migrateLegacyCustomCredential(this.#preferences.loadState().activeModelProfile);
  }

  listProviders(): readonly DesktopProviderSummary[] {
    const active = this.#preferences.loadState().activeModelProfile;
    return this.#providers.listProviders().map((provider) => {
      const credential = provider.id !== "openai-compatible" ? this.#credentials.read(provider.id)
        : active?.providerId === provider.id ? this.#credentials.describeCustom(active) : { status: "missing" as const };
      return {
        id: provider.id,
        displayName: provider.displayName,
        keyPlaceholder: provider.keyPlaceholder?.trim() || "API Key",
        efforts: Object.freeze([...(provider.efforts ?? [])]),
        fallbackModelIds: Object.freeze([...(provider.fallbackModelIds ?? [])]),
        allowManualModel: provider.allowManualModel ?? false,
        allowCustomBaseUrl: provider.allowCustomBaseUrl ?? false,
        credentialStatus: credential.status,
        ...(credential.status === "available" || credential.status === "needs_reentry"
          ? { credentialPersistence: credential.persistence }
          : {}),
      };
    });
  }

  async discoverModels(request: DesktopDiscoverModelsRequest): Promise<readonly DesktopModelOption[]> {
    const providerId = requiredText(request.providerId, "providerId") as ProviderId;
    const provider = this.#registeredProvider(providerId);
    const endpoint = endpointFrom(request);
    this.#assertCustomBaseUrlAllowed(provider, endpoint.customBaseUrl);
    const credential = this.#credentialFor(endpoint, request.apiKey);
    try {
      const models = await this.#providers.discoverModels(endpoint, credential);
      return models
        .filter((model) => typeof model.id === "string" && model.id.trim().length > 0)
        .map((model) => {
          const id = model.id.trim();
          return {
            id,
            displayName: typeof model.displayName === "string" && model.displayName.trim().length > 0
              ? model.displayName.trim()
              : id,
            ...(model.source === "live" || model.source === "fallback" ? {source: model.source} : {}),
          };
        });
    } catch {
      throw new Error("无法获取可用模型，请检查设置后重试。");
    }
  }

  async testAndSave(request: DesktopTestModelRequest): Promise<DesktopModelTestResult> {
    const profile = profileFrom(request);
    const provider = this.#registeredProvider(profile.providerId);
    this.#assertCustomBaseUrlAllowed(provider, profile.customBaseUrl);
    const credential = this.#credentialFor(profile, request.apiKey);
    const checkedAt = this.#now();
    let report: DesktopProbeSummary;
    try {
      report = probeSummary(await this.#providers.probe(profile, credential), credential, checkedAt, profile);
    } catch {
      report = failedProbeSummary(checkedAt, profile);
    }

    const state = this.#preferences.loadState();
    if (report.status === "ready") {
      if (!profile.noAuth) this.#credentials.save(profile, credential);
      this.#preferences.saveState({
        ...state,
        activeModelProfile: report.code === "DIRECT_READY" ? { ...profile, directOnly: true } : profile,
        latestProbe: report,
      });
    } else {
      this.#preferences.saveState({ ...state, latestProbe: report });
    }
    return { report, snapshot: this.snapshot() };
  }

  customCredentialStatus(request: DesktopDiscoverModelsRequest): DesktopCredentialReadResult["status"] {
    if (request.providerId !== "openai-compatible") throw new TypeError("Expected a custom endpoint");
    const endpoint = endpointFrom(request);
    return this.#credentials.describeCustom(endpoint).status;
  }

  forgetCredential(providerIdInput: ProviderId, endpoint?: DesktopDiscoverModelsRequest): void {
    const providerId = requiredText(providerIdInput, "providerId") as ProviderId;
    this.#registeredProvider(providerId);
    const state = this.#preferences.loadState();
    const active = state.activeModelProfile;
    const target = endpoint ? endpointFrom(endpoint) : active?.providerId === providerId ? active : undefined;
    if (target && target.providerId !== providerId) throw new TypeError("Credential provider mismatch");
    if (providerId === "openai-compatible" && !target) return;
    this.#credentials.forget(target ?? providerId);
    this.#preferences.saveState({
      ...state,
      ...(active?.providerId === providerId && active.customBaseUrl === target?.customBaseUrl ? { activeModelProfile: undefined } : {}),
    });
  }

  snapshot(): DesktopModelServiceSnapshot {
    let state = this.#preferences.loadState();
    const retiredActive = state.activeModelProfile?.providerId === "deepseek"
      && !isCurrentDeepSeekModelId(state.activeModelProfile.modelId);
    const retiredProbe = state.latestProbe?.providerId === "deepseek"
      && typeof state.latestProbe.modelId === "string"
      && !isCurrentDeepSeekModelId(state.latestProbe.modelId);
    if (retiredActive || retiredProbe) {
      state = {
        ...state,
        ...(retiredActive ? { activeModelProfile: undefined } : {}),
        ...((retiredActive || retiredProbe) ? { latestProbe: undefined } : {}),
      };
      this.#preferences.saveState(state);
    }
    const latestProbe = state.latestProbe?.providerId === "openai-compatible"
      && state.latestProbe.customBaseUrl !== state.activeModelProfile?.customBaseUrl ? undefined : state.latestProbe;
    return {
      providers: this.listProviders(),
      ...(state.activeModelProfile === undefined ? {} : { activeModelProfile: state.activeModelProfile }),
      ...(latestProbe === undefined ? {} : { latestProbe }),
      credentialStore: this.#credentials.snapshot(state.activeModelProfile),
    };
  }

  #credentialFor(endpoint: DesktopDiscoverModelsRequest, suppliedApiKey: string | undefined): string {
    if (endpoint.noAuth) return "";
    if (suppliedApiKey !== undefined) {
      return requiredText(suppliedApiKey, "API Key");
    }
    const stored = this.#credentials.read(endpoint);
    if (stored.status === "available") {
      return stored.credential;
    }
    if (stored.status === "needs_reentry") {
      throw new TypeError("保存的 API Key 无法读取，请重新输入。");
    }
    throw new TypeError("请先输入 API Key。");
  }

  #registeredProvider(providerId: ProviderId): DesktopRegisteredProvider {
    const provider = this.#providers.listProviders().find((candidate) => candidate.id === providerId);
    if (provider === undefined) {
      throw new TypeError("不支持的模型服务商。");
    }
    return provider;
  }

  #assertCustomBaseUrlAllowed(
    provider: DesktopRegisteredProvider,
    customBaseUrl: string | undefined,
  ): void {
    if (customBaseUrl !== undefined && provider.allowCustomBaseUrl !== true) {
      throw new TypeError("此服务商不支持自定义接口地址。");
    }
  }
}
