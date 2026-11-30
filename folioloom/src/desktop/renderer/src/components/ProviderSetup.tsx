import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";

import type {
  DesktopDiscoverModelsRequest,
  DesktopEndpointRequest,
  DesktopModelProbe,
  DesktopModelOption,
  DesktopModelSummary,
  DesktopOnboardingProvider,
  DesktopOnboardingState,
  DesktopResult,
  DesktopTestModelRequest,
  DesktopTestModelResult,
} from "../../../contracts.js";
import { redactTechnicalDetails, TechnicalDetails } from "./TechnicalDetails.js";
import { CUSTOM_OPTION_KEYS, customEndpointOptions, validateCustomOpenAICompatibleBaseUrl } from "../../../../providers/custom-endpoint.js";
import type { CustomEndpointOptions } from "../../../../providers/types.js";

interface ConnectionFeedback {
  status: DesktopModelProbe["status"];
  message: string;
  technicalDetails?: string;
}

interface ProviderSetupProps {
  providers: readonly DesktopOnboardingProvider[];
  activeModel?: DesktopModelSummary;
  latestProbe?: DesktopModelProbe;
  busy: boolean;
  onDiscoverModels(request: DesktopDiscoverModelsRequest): Promise<DesktopResult<readonly DesktopModelOption[]>>;
  onTestModel(request: DesktopTestModelRequest): Promise<DesktopResult<DesktopTestModelResult>>;
  onCustomCredentialStatus?(request: DesktopEndpointRequest): Promise<DesktopResult<DesktopOnboardingProvider["credentialStatus"]>>;
  onForgetCredential(target: string | DesktopEndpointRequest): Promise<DesktopResult<DesktopOnboardingState>>;
  onDraftValidityChange?(matchesActive: boolean): void;
}

const SAVED_CREDENTIAL_MASK = "••••••••••••";

function canonicalUrl(value: string, options: CustomEndpointOptions): string | undefined {
  try { return validateCustomOpenAICompatibleBaseUrl(value, options); }
  catch { return undefined; }
}

function firstModel(provider: DesktopOnboardingProvider | undefined): string {
  return provider?.fallbackModelIds[0] ?? "";
}

function initialProviderId(
  directProviders: readonly DesktopOnboardingProvider[],
  additionalProviders: readonly DesktopOnboardingProvider[],
  activeModel: DesktopModelSummary | undefined,
): string {
  const providers = [...directProviders, ...additionalProviders];
  if (activeModel !== undefined && providers.some((provider) => provider.id === activeModel.providerId)) {
    return activeModel.providerId;
  }
  return directProviders[0]?.id ?? additionalProviders[0]?.id ?? "";
}

function probeFeedback(report: DesktopModelProbe, noAuth = false): ConnectionFeedback {
  if (report.status === "ready") {
    return { status: "ready", message: noAuth ? "连接成功，此端点不使用 API Key。" : "连接成功，API Key 已安全保存。" };
  }
  if (report.status === "limited") {
    return {
      status: "limited",
      message: report.message?.trim() || "已经连接到模型，但它没有通过完整能力检查。",
    };
  }
  return {
    status: "failed",
    message: report.message?.trim() || "连接测试失败，请检查 API Key、模型和网络后重试。",
  };
}

function shouldShowPersistedProbe(
  probe: DesktopModelProbe | undefined,
  activeModel: DesktopModelSummary | undefined,
): probe is DesktopModelProbe {
  if (probe === undefined || activeModel === undefined) {
    return probe !== undefined;
  }
  if (probe.providerId !== undefined || probe.modelId !== undefined) {
    return probe.providerId === activeModel.providerId && probe.modelId === activeModel.modelId;
  }
  return probe.status === "ready";
}

export function ProviderSetup({
  providers,
  activeModel,
  latestProbe,
  busy,
  onDiscoverModels,
  onCustomCredentialStatus,
  onTestModel,
  onForgetCredential,
  onDraftValidityChange,
}: ProviderSetupProps): JSX.Element {
  const directProviders = useMemo(
    () => providers.filter((provider) => !provider.allowCustomBaseUrl),
    [providers],
  );
  const additionalProviders = useMemo(
    () => providers.filter((provider) => provider.allowCustomBaseUrl),
    [providers],
  );
  const [showMoreServices, setShowMoreServices] = useState(
    () => activeModel !== undefined && additionalProviders.some((provider) => provider.id === activeModel.providerId),
  );
  const [providerId, setProviderId] = useState(
    () => initialProviderId(directProviders, additionalProviders, activeModel),
  );
  const [apiKey, setApiKey] = useState("");
  const [modelId, setModelId] = useState("");
  const [reasoningEffort, setReasoningEffort] = useState("");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customOptions, setCustomOptions] = useState<CustomEndpointOptions>({});
  const [endpointStatus, setEndpointStatus] = useState<{ url: string; status: DesktopOnboardingProvider["credentialStatus"] }>();
  const [discoveredModels, setDiscoveredModels] = useState<readonly DesktopModelOption[] | undefined>();
  const [scanningModels, setScanningModels] = useState(false);
  const [discoveryFeedback, setDiscoveryFeedback] = useState<string>();
  const scanGeneration = useRef(0);
  const lastScanOrigin = useRef<string | undefined>(undefined);
  const scanningRef = useRef(false);
  const discoverCallback = useRef(onDiscoverModels);
  discoverCallback.current = onDiscoverModels;
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionFeedback, setConnectionFeedback] = useState<ConnectionFeedback | undefined>(
    () => shouldShowPersistedProbe(latestProbe, activeModel) ? probeFeedback(latestProbe, activeModel?.noAuth) : undefined,
  );
  const synchronizedActiveModel = useRef<string | undefined>(undefined);
  const synchronizedProviderId = useRef(providerId);

  const selectedProvider = providers.find((provider) => provider.id === providerId) ?? directProviders[0] ?? additionalProviders[0];

  useLayoutEffect(() => {
    if (activeModel === undefined
      || !providers.some((provider) => provider.id === activeModel.providerId)) {
      return;
    }
    const signature = [
      activeModel.providerId,
      activeModel.modelId,
      activeModel.reasoningEffort ?? "",
      activeModel.customBaseUrl ?? "",
      ...CUSTOM_OPTION_KEYS.map(key => activeModel[key]),
      activeModel.capability,
    ].join("\0");
    if (synchronizedActiveModel.current === signature) return;
    synchronizedActiveModel.current = signature;
    setProviderId(activeModel.providerId);
    setModelId(activeModel.modelId);
    setReasoningEffort(activeModel.reasoningEffort ?? "");
    setCustomBaseUrl(activeModel.customBaseUrl ?? "");
    setCustomOptions(customEndpointOptions(activeModel.providerId, activeModel));
    setApiKey("");
    setDiscoveredModels(undefined);
  }, [activeModel, providers]);

  useLayoutEffect(() => {
    if (selectedProvider === undefined) return;
    const providerChanged = synchronizedProviderId.current !== selectedProvider.id;
    synchronizedProviderId.current = selectedProvider.id;
    const savedModel = activeModel?.providerId === selectedProvider.id ? activeModel : undefined;
    setModelId(savedModel?.modelId ?? firstModel(selectedProvider));
    setReasoningEffort(savedModel?.reasoningEffort ?? (selectedProvider.allowCustomBaseUrl ? "" : selectedProvider.efforts[0]) ?? "");
    setCustomBaseUrl(savedModel?.customBaseUrl ?? "");
    setCustomOptions(savedModel ? customEndpointOptions(savedModel.providerId, savedModel) : {});
    setDiscoveredModels(undefined);
    setApiKey("");
    if (providerChanged) setConnectionFeedback(undefined);
  }, [selectedProvider?.id]);

  const listedModelOptions = discoveredModels
    ?? (selectedProvider?.fallbackModelIds ?? []).map((id) => ({ id, displayName: id }));
  const modelOptions = modelId !== "" && !listedModelOptions.some((model) => model.id === modelId)
    ? [{ id: modelId, displayName: modelId }, ...listedModelOptions]
    : listedModelOptions;
  const custom = selectedProvider?.allowCustomBaseUrl === true;
  const draftUrl = custom ? canonicalUrl(customBaseUrl, customOptions) : undefined;
  const activeEndpoint = custom && draftUrl !== undefined && activeModel?.providerId === selectedProvider?.id
    && draftUrl === canonicalUrl(activeModel?.customBaseUrl ?? "", activeModel ?? {});
  const statusFromActive = activeEndpoint && !activeModel?.noAuth;
  const credentialStatus = !custom ? selectedProvider?.credentialStatus : customOptions.noAuth ? "missing"
    : statusFromActive ? selectedProvider?.credentialStatus : endpointStatus?.url === draftUrl ? endpointStatus?.status : "missing";
  const endpoint: DesktopEndpointRequest = { providerId: selectedProvider?.id ?? providerId,
    ...(custom ? { customBaseUrl: draftUrl, ...customOptions } : {}) };
  const endpointSignature = JSON.stringify(endpoint);
  useEffect(() => {
    if (!custom || !draftUrl || statusFromActive || customOptions.noAuth || !onCustomCredentialStatus) return;
    let current = true;
    const timer = setTimeout(() => {
      void onCustomCredentialStatus(endpoint).then(result => {
        if (current) setEndpointStatus({ url: draftUrl, status: result.ok ? result.value : "missing" });
      }).catch(() => { if (current) setEndpointStatus(undefined); });
    }, 200);
    return () => { current = false; clearTimeout(timer); };
  }, [endpointSignature, statusFromActive, onCustomCredentialStatus]);
  const formLocked = busy || testingConnection || (scanningModels && !custom);
  const lockedRef = useRef(formLocked);
  lockedRef.current = formLocked;
  const discoveryOrigin = JSON.stringify([endpointSignature, apiKey, credentialStatus]);

  useLayoutEffect(() => {
    scanGeneration.current++;
    lastScanOrigin.current = undefined;
    scanningRef.current = false;
    setScanningModels(false);
    setDiscoveredModels(undefined);
    setDiscoveryFeedback(undefined);
    return () => { scanGeneration.current++; };
  }, [discoveryOrigin]);

  useEffect(() => {
    if (selectedProvider === undefined || (custom && !draftUrl)
      || (!customOptions.noAuth && apiKey.trim() === "" && credentialStatus !== "available")) return;
    let timer: ReturnType<typeof setTimeout>;
    const attempt = () => {
      if (lastScanOrigin.current === discoveryOrigin) return;
      if (lockedRef.current) { timer = setTimeout(attempt, 200); return; }
      void discoverModels();
    };
    timer = setTimeout(attempt, 800);
    return () => clearTimeout(timer);
  }, [discoveryOrigin]);
  const draftMatchesActive = apiKey === ""
    && activeModel?.capability === "ready"
    && selectedProvider?.id === activeModel.providerId
    && modelId === activeModel.modelId
    && reasoningEffort === (activeModel.reasoningEffort ?? "")
    && (!custom || (activeEndpoint && CUSTOM_OPTION_KEYS.every(key => customOptions[key] === activeModel[key])));

  useEffect(() => {
    onDraftValidityChange?.(draftMatchesActive);
  }, [draftMatchesActive, onDraftValidityChange]);

  function chooseProvider(nextProvider: DesktopOnboardingProvider): void {
    if (formLocked) return;
    if (nextProvider.allowCustomBaseUrl) setShowMoreServices(true);
    setProviderId(nextProvider.id);
  }

  async function discoverModels(): Promise<void> {
    if (selectedProvider === undefined || scanningRef.current || (custom && !draftUrl)) return;
    const generation = ++scanGeneration.current;
    lastScanOrigin.current = discoveryOrigin;
    scanningRef.current = true;
    setScanningModels(true);
    setDiscoveryFeedback(undefined);
    try {
      const result = await discoverCallback.current({
        ...endpoint,
        ...(apiKey === "" || customOptions.noAuth ? {} : { apiKey }),
      });
      if (generation !== scanGeneration.current) return;
      if (!result.ok) {
        setDiscoveryFeedback("模型列表更新失败，请检查凭据或网络后刷新。");
        return;
      }
      setDiscoveredModels(result.value);
      // A refresh discovers choices; it does not silently choose a new model.
      setModelId((selected) => selected || result.value[0]?.id || "");
      if (result.value.length === 0) {
        setDiscoveryFeedback("服务端未返回可用模型，当前选择保持不变。");
      } else if (result.value.some((model) => model.source === "fallback")) {
        setDiscoveryFeedback("当前显示内置备用列表，未能确认服务端实时模型；可稍后刷新。");
      } else if (result.value.every((model) => model.source === "live")) {
        setDiscoveryFeedback(`实时列表：${result.value.length} 个模型 · ${new Date().toLocaleTimeString()}`);
      } else {
        setDiscoveryFeedback(`已获取 ${result.value.length} 个模型。`);
      }
    } catch {
      if (generation === scanGeneration.current) {
        setDiscoveryFeedback("模型列表更新失败，请检查凭据或网络后刷新。");
      }
    } finally {
      if (generation === scanGeneration.current) {
        scanningRef.current = false;
        setScanningModels(false);
      }
    }
  }

  async function testConnection(): Promise<void> {
    if (selectedProvider === undefined || modelId === "") return;
    setTestingConnection(true);
    setConnectionFeedback(undefined);
    try {
      const request: DesktopTestModelRequest = {
        ...endpoint,
        ...(apiKey === "" || customOptions.noAuth ? {} : { apiKey }),
        modelId,
        ...(reasoningEffort === "" ? {} : { reasoningEffort }),
      };
      const result = await onTestModel(request);
      if (!result.ok) {
        setConnectionFeedback({
          status: "failed",
          message: result.error.message.trim().length === 0
            ? "连接测试未能完成，请检查设置后重试。"
            : redactTechnicalDetails(result.error.message.trim()),
          ...(result.error.technicalDetails === undefined
            ? {}
            : { technicalDetails: redactTechnicalDetails(result.error.technicalDetails) }),
        });
        return;
      }
      setConnectionFeedback(probeFeedback(result.value.report, customOptions.noAuth));
      if (result.value.report.status === "ready") {
        setApiKey("");
      }
    } catch {
      setConnectionFeedback({
        status: "failed",
        message: "连接测试未能完成，请检查设置后重试。",
      });
    } finally {
      setTestingConnection(false);
    }
  }

  async function forgetCredential(): Promise<void> {
    if (selectedProvider === undefined) return;
    const result = await onForgetCredential(custom ? endpoint : selectedProvider.id);
    if (result.ok) {
      setApiKey("");
      setEndpointStatus(undefined);
      setConnectionFeedback(undefined);
    }
  }

  const configured = credentialStatus === "available" || credentialStatus === "needs_reentry";
  const credentialAvailable = credentialStatus === "available";
  const canTest = selectedProvider !== undefined && modelId !== "" && !formLocked && (!custom || Boolean(draftUrl));

  function changeEndpoint(value: string): void {
    if (!draftUrl || draftUrl !== canonicalUrl(value, customOptions)) setApiKey("");
    setCustomBaseUrl(value);
    setEndpointStatus(undefined);
    setConnectionFeedback(undefined);
  }

  function changeOptions(options: CustomEndpointOptions): void {
    setCustomOptions(options);
    setConnectionFeedback(undefined);
  }

  return (
    <section className="provider-setup" aria-label="模型设置">
      <div className="provider-section">
        <p className="field-label">常用服务</p>
        <div className="provider-grid">
          {directProviders.map((provider) => (
            <button
              className={`provider-choice${provider.id === selectedProvider?.id ? " is-selected" : ""}`}
              type="button"
              key={provider.id}
              onClick={() => chooseProvider(provider)}
              aria-pressed={provider.id === selectedProvider?.id}
              disabled={formLocked}
            >
              {provider.displayName}
            </button>
          ))}
        </div>
        {additionalProviders.length === 0 ? null : (
          <button
            className="text-button"
            type="button"
            aria-expanded={showMoreServices}
            onClick={() => setShowMoreServices((shown) => !shown)}
            disabled={formLocked}
          >
            更多服务
          </button>
        )}
        {!showMoreServices ? null : (
          <div className="provider-grid provider-grid-more">
            {additionalProviders.map((provider) => (
              <button
                className={`provider-choice${provider.id === selectedProvider?.id ? " is-selected" : ""}`}
                type="button"
                key={provider.id}
                onClick={() => chooseProvider(provider)}
                aria-pressed={provider.id === selectedProvider?.id}
                disabled={formLocked}
              >
                {provider.displayName}
              </button>
            ))}
          </div>
        )}
      </div>

      {selectedProvider === undefined ? (
        <p className="inline-note">暂时没有可用的模型服务。</p>
      ) : (
        <div className="provider-form">
          <label className="field">
            <span>API Key</span>
            <input
              aria-label="API Key"
              autoComplete="off"
              value={apiKey}
              className={credentialAvailable ? "has-saved-credential" : undefined}
              placeholder={credentialAvailable ? SAVED_CREDENTIAL_MASK : selectedProvider.keyPlaceholder}
              onChange={(event) => {
                setApiKey(event.target.value);
                setConnectionFeedback(undefined);
              }}
              type="password"
              disabled={formLocked || customOptions.noAuth}
            />
          </label>

          {selectedProvider.allowCustomBaseUrl ? (
            <><label className="field">
              <span>Base URL</span>
              <input
                aria-label="Base URL"
                autoComplete="off"
                value={customBaseUrl}
                placeholder="https://api.example.com/v1"
                onChange={(event) => changeEndpoint(event.target.value)}
                disabled={formLocked}
              />
            </label>
            <label className="field"><span>API 协议</span>
              <select value={customOptions.apiFamily ?? "openai-chat"} disabled={formLocked} onChange={event =>
                changeOptions({ ...customOptions, apiFamily: event.target.value === "openai-responses" ? "openai-responses" : undefined, outputTokenField: undefined })}>
                <option value="openai-chat">openai-chat</option><option value="openai-responses">openai-responses</option>
              </select>
            </label>
            <label className="field"><span>输出 Token 字段</span>
              <select value={customOptions.apiFamily === "openai-responses" ? "max_output_tokens" : customOptions.outputTokenField ?? "max_completion_tokens"}
                disabled={formLocked || customOptions.apiFamily === "openai-responses"} onChange={event =>
                  changeOptions({ ...customOptions, outputTokenField: event.target.value === "max_tokens" ? "max_tokens" : undefined })}>
                {customOptions.apiFamily === "openai-responses" ? <option>max_output_tokens</option> :
                  <><option>max_completion_tokens</option><option>max_tokens</option></>}
              </select>
            </label>
            <label><input type="checkbox" checked={customOptions.allowLanHttp ?? false} disabled={formLocked}
              onChange={event => changeOptions({ ...customOptions, allowLanHttp: event.target.checked || undefined })} /> 允许内网 HTTP（RFC1918 或 .local）</label>
            <label><input type="checkbox" checked={customOptions.noAuth ?? false} disabled={formLocked}
              onChange={event => { setApiKey(""); changeOptions({ ...customOptions, noAuth: event.target.checked || undefined }); }} /> 本地端点不使用 API Key</label>
            {customBaseUrl && !draftUrl ? <p className="inline-note">请使用 HTTPS 或本机回环地址；内网 HTTP 需显式允许，免密仅适用于本地或内网地址。</p> : null}</>
          ) : null}

          <div className="field model-field">
            <span>模型</span>
            <div className="model-row">
              <select value={modelId} onChange={(event) => setModelId(event.target.value)} aria-label="模型" disabled={formLocked}>
                {modelOptions.length === 0 ? <option value="">请选择模型</option> : null}
                {modelOptions.map((model) => <option value={model.id} key={model.id}>{model.displayName}</option>)}
              </select>
              <button className="quiet-button" type="button" onClick={() => { void discoverModels(); }} disabled={formLocked || scanningModels || (custom && !draftUrl)}>
                {scanningModels ? "正在扫描…" : "刷新模型"}
              </button>
            </div>
            {discoveryFeedback === undefined ? null : <p className="inline-note" role="status">{discoveryFeedback}</p>}
            {discoveredModels !== undefined && modelId !== "" && !discoveredModels.some((model) => model.id === modelId)
              ? <p className="inline-note">当前选择不在本次列表中，已保留；可刷新或选择其他模型后测试连接。</p> : null}
          </div>

          {selectedProvider.allowManualModel ? (
            <label className="field">
              <span>或填写模型名称</span>
              <input
                value={modelId}
                placeholder="model-id"
                onChange={(event) => setModelId(event.target.value)}
                disabled={formLocked}
              />
            </label>
          ) : null}

          {selectedProvider.efforts.length === 0 ? null : (
            <div className="field">
              <span>推理强度</span>
              <div className="effort-list" role="group" aria-label="推理强度">
                {custom && <button type="button" aria-pressed={reasoningEffort === ""} disabled={formLocked}
                  className={`effort-choice${reasoningEffort === "" ? " is-selected" : ""}`} onClick={() => setReasoningEffort("")}>不传</button>}
                {selectedProvider.efforts.map((effort) => (
                  <button
                    className={`effort-choice${reasoningEffort === effort ? " is-selected" : ""}`}
                    type="button"
                    key={effort}
                    aria-pressed={reasoningEffort === effort}
                    onClick={() => setReasoningEffort(effort)}
                    disabled={formLocked}
                  >
                    {effort}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="provider-actions">
            <button className="primary-button" type="button" onClick={() => { void testConnection(); }} disabled={!canTest}>
              {testingConnection ? "正在测试…" : "测试连接"}
            </button>
            {configured ? (
              <button className="quiet-button" type="button" onClick={() => { void forgetCredential(); }} disabled={formLocked}>
                忘记此密钥
              </button>
            ) : null}
            {activeModel?.providerId === selectedProvider.id && (!custom || activeEndpoint) ? <span className="model-status">当前已选择 {activeModel.modelId}</span> : null}
          </div>
          {connectionFeedback === undefined ? null : (
            <div className={`connection-feedback is-${connectionFeedback.status}`} role="status" aria-live="polite">
              <p>{connectionFeedback.message}</p>
              <TechnicalDetails details={connectionFeedback.technicalDetails} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
