import {
  type DesktopCapabilityReport,
  type DesktopDiscoverModelsRequest,
  type DesktopProviderRegistry,
  type DesktopRegisteredProvider,
} from "../desktop-model-service.js";
import { CUSTOM_EFFORTS, CUSTOM_OPTION_KEYS } from "../../providers/custom-endpoint.js";
import { createProviderRuntime } from "../../providers/runtime.js";
import type { DesktopCredentialStore } from "../desktop-credential-store.js";
import type { DesktopPreferences } from "../desktop-preferences.js";
import type { DesktopRuntimeResolver, DesktopTranslationRuntime } from "../desktop-runtime-plan.js";
import { probeProviderCapabilities } from "../../providers/capability-probe.js";
import { ProviderRegistry, providerRegistry } from "../../providers/registry.js";
import type { ModelProfile, ProviderId } from "../../providers/types.js";

const RETRYABLE_PROBE_CODES = new Set([
  "RATE_LIMITED",
  "PROVIDER_BUSY",
  "REQUEST_TIMEOUT",
  "PROVIDER_UNREACHABLE",
]);

function providerId(value: string): ProviderId {
  return value as ProviderId;
}

function resolvedProfile(
  registry: ProviderRegistry,
  profile: ModelProfile,
): ModelProfile {
  const definition = registry.get(profile.providerId);
  if (profile.customBaseUrl !== undefined && !definition.allowCustomBaseUrl) {
    throw new TypeError("customBaseUrl is only supported by the custom OpenAI-compatible provider");
  }
  return registry.resolve(profile).profile;
}

function discoveryProfile(
  registry: ProviderRegistry,
  request: Omit<DesktopDiscoverModelsRequest, "apiKey">,
): ModelProfile {
  const id = providerId(request.providerId);
  const definition = registry.get(id);
  return resolvedProfile(registry, {
    ...request,
    providerId: id,
    // Model discovery has no selected model yet; the registry only requires a
    // non-empty id to resolve the provider's trusted base URL and policy.
    modelId: definition.fallbackModels[0] ?? "folioloom-manual-model",
  });
}

function registeredProvider(definition: ReturnType<ProviderRegistry["get"]>): DesktopRegisteredProvider {
  return {
    id: definition.id,
    displayName: definition.displayName,
    keyPlaceholder: definition.keyPlaceholder,
    efforts: definition.id === "openai-compatible" ? CUSTOM_EFFORTS : definition.capabilities.efforts,
    fallbackModelIds: definition.fallbackModels,
    allowManualModel: definition.allowManualModel,
    allowCustomBaseUrl: definition.allowCustomBaseUrl,
  };
}

function retryableReport(code: string | undefined, status: DesktopCapabilityReport["status"]): boolean {
  return status === "failed" && code !== undefined && RETRYABLE_PROBE_CODES.has(code);
}

function sameEndpoint(left: ModelProfile, right: ModelProfile): boolean {
  return left.providerId === right.providerId && left.customBaseUrl === right.customBaseUrl
    && CUSTOM_OPTION_KEYS.every(key => left[key] === right[key]);
}

export function createDesktopRuntimeResolver(preferences: DesktopPreferences, credentials: DesktopCredentialStore): DesktopRuntimeResolver {
  function credentialFor(profile: ModelProfile): string | undefined {
    if (profile.noAuth) return "";
    const stored = credentials.read(profile);
    return stored.status === "available" ? stored.credential : undefined;
  }
  return { async resolve(workflow) {
    const profile = preferences.loadState().activeModelProfile;
    if (!profile) return undefined;
    const credential = credentialFor(profile);
    if (credential === undefined) return undefined;
    if (workflow === "supervised" && profile.directOnly) {
      const report = await probeProviderCapabilities({ profile, credential, workflow });
      if (report.status !== "ready") throw new Error(report.message);
      const state = preferences.loadState();
      const current = state.activeModelProfile;
      if (!current || !sameEndpoint(current, profile) || current.modelId !== profile.modelId
        || current.reasoningEffort !== profile.reasoningEffort || credentialFor(current) !== credential) return undefined;
      if (current.directOnly) {
        const { directOnly: _tested, ...tested } = current;
        preferences.saveState({ ...state, activeModelProfile: tested });
      }
    }
    const createRuntime = (candidate: ModelProfile): DesktopTranslationRuntime => {
      const resolved = providerRegistry.resolve(candidate);
      if (!sameEndpoint(resolved.profile, profile)) throw new Error("Derived runtime changed credential endpoint");
      const runtime = createProviderRuntime(resolved.profile, credential);
      return { profile: resolved.profile, model: runtime.model, streamFn: runtime.streamFn,
        supportedEfforts: resolved.definition.capabilities.efforts, createWithProfile: createRuntime };
    };
    return createRuntime(profile);
  } };
}

/**
 * Adapts the provider registry to the desktop model service without leaking
 * trusted preset URLs, StreamFn instances, or credentials to renderer DTOs.
 */
export function createDesktopProviderRegistryAdapter(
  registry: ProviderRegistry = providerRegistry,
): DesktopProviderRegistry {
  return {
    listProviders() {
      return registry.list().map(registeredProvider);
    },
    async discoverModels(request, credential) {
      const profile = discoveryProfile(registry, request);
      const models = await registry.discoverModels({ profile, credential, forceLive: true });
      return models.map((model) => ({ id: model.id, displayName: model.id, source: model.source }));
    },
    async probe(profile, credential) {
      const resolved = resolvedProfile(registry, profile);
      const report = await probeProviderCapabilities({ profile: resolved, credential, registry, workflow: "direct" });
      return {
        status: report.status,
        ...(report.status === "ready" ? { code: "DIRECT_READY" } : report.code ? { code: report.code } : {}),
        message: report.message,
        retryable: retryableReport(report.code, report.status),
      };
    },
  };
}
