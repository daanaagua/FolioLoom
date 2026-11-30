import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {userEvent} from "@testing-library/user-event";
import {afterEach, describe, expect, it, vi} from "vitest";
import {ProviderSetup} from "./ProviderSetup.js";
import type {DesktopModelOption, DesktopOnboardingProvider, DesktopResult} from "../../../contracts.js";

afterEach(cleanup);
const provider: DesktopOnboardingProvider = {id:"deepseek",displayName:"DeepSeek",
  keyPlaceholder:"API Key", efforts:["off","low","high","max"],
  fallbackModelIds:["deepseek-flash","deepseek-v4-flash"], allowManualModel:false,
  allowCustomBaseUrl:false, credentialStatus:"available"};
function props(discover = vi.fn().mockResolvedValue({ok:true,value:[]})) {
  return {providers:[provider], busy:false, onDiscoverModels:discover,
    onTestModel:vi.fn(), onForgetCredential:vi.fn()};
}

describe("live model discovery", () => {
  const custom = { ...provider, id: "openai-compatible", displayName: "自定义", allowCustomBaseUrl: true,
    fallbackModelIds: [], efforts: ["low", "high"], allowManualModel: true };
  const active = { providerId: custom.id, modelId: "manual", customBaseUrl: "http://localhost:8123/alpha/v1", capability: "ready" as const };

  it("clears an edited key and saved mask on address change, and drops the old scan", async () => {
    let finish!: (value: DesktopResult<readonly DesktopModelOption[]>) => void;
    const discover = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ ok: true, value: [] });
    const callbacks = props(discover);
    callbacks.onTestModel.mockResolvedValue({ ok: true, value: { report: { status: "ready" } } });
    render(<ProviderSetup {...callbacks} providers={[custom]} activeModel={active}
      onCustomCredentialStatus={vi.fn().mockResolvedValue({ ok: true, value: "missing" })} />);
    const key = screen.getByLabelText("API Key") as HTMLInputElement;
    expect(key.placeholder).toMatch(/•/);
    fireEvent.change(key, { target: { value: "alpha-edited-key" } });
    fireEvent.click(screen.getByRole("button", { name: "刷新模型" }));
    expect(discover).toHaveBeenCalledWith({ providerId: custom.id, customBaseUrl: active.customBaseUrl, apiKey: "alpha-edited-key" });
    const beta = { providerId: custom.id, customBaseUrl: "http://localhost:8123/beta/v1" };
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: beta.customBaseUrl } });
    expect(key.value).toBe("");
    expect(key.placeholder).not.toMatch(/•/);
    await act(async () => { finish({ ok: true, value: [{ id: "alpha-only", displayName: "alpha-only" }] }); });
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 900)));
    expect(discover).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("option", { name: "alpha-only" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "刷新模型" }));
    await waitFor(() => expect(discover).toHaveBeenLastCalledWith(beta));
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    await waitFor(() => expect(callbacks.onTestModel).toHaveBeenCalledWith({ ...beta, modelId: "manual" }));
  });

  it("auto-scans the current local endpoint without a key and probes the selected Responses effort", async () => {
    const callbacks = props();
    callbacks.onTestModel.mockResolvedValue({ ok: true, value: { report: { status: "ready" } } });
    render(<ProviderSetup {...callbacks} providers={[custom]} activeModel={active} />);
    const key = screen.getByLabelText("API Key") as HTMLInputElement;
    fireEvent.change(key, { target: { value: "never-send-this" } });
    fireEvent.click(screen.getByLabelText(/本地端点不使用 API Key/));
    fireEvent.change(screen.getByLabelText("API 协议"), { target: { value: "openai-responses" } });
    fireEvent.click(screen.getByRole("button", { name: "low" }));
    const endpoint = { providerId: custom.id, customBaseUrl: active.customBaseUrl, noAuth: true, apiFamily: "openai-responses" };
    await waitFor(() => expect(callbacks.onDiscoverModels).toHaveBeenCalledWith(endpoint), { timeout: 2000 });
    expect(key.value).toBe("");
    expect(key.disabled).toBe(true);
    expect((screen.getByLabelText("输出 Token 字段") as HTMLSelectElement).value).toBe("max_output_tokens");
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    await waitFor(() => expect(callbacks.onTestModel).toHaveBeenCalledWith({ ...endpoint, modelId: "manual", reasoningEffort: "low" }));
    expect(await screen.findByText(/连接成功，此端点不使用 API Key/)).toBeTruthy();
  });

  it("rescans when returning to a provider after visiting one without credentials", async () => {
    const user = userEvent.setup();
    const discover=vi.fn().mockResolvedValue({ok:true,value:[
      {id:"deepseek-flash",displayName:"deepseek-flash",source:"live"},
    ]});
    render(<ProviderSetup {...props(discover)} providers={[provider,
      {...provider,id:"kimi-cn",displayName:"Kimi",credentialStatus:"missing"},
    ]} />);
    await waitFor(()=>expect(discover).toHaveBeenCalledTimes(1), {timeout:2000});
    await user.click(screen.getByRole("button",{name:"Kimi"}));
    await user.click(screen.getByRole("button",{name:"DeepSeek"}));
    await waitFor(()=>expect(discover).toHaveBeenCalledTimes(2), {timeout:2000});
    expect(screen.getByText(/实时列表/)).toBeTruthy();
  });

  it("manual refresh can repeat and keeps the user's draft selection", async () => {
    const user = userEvent.setup();
    const discover = vi.fn().mockResolvedValue({ok:true,value:[
      {id:"deepseek-flash",displayName:"deepseek-flash",source:"live"},
    ]});
    render(<ProviderSetup {...props(discover)} providers={[{...provider,credentialStatus:"missing"}]} />);
    await user.selectOptions(screen.getByLabelText("模型"), "deepseek-v4-flash");
    await user.click(screen.getByRole("button",{name:"刷新模型"}));
    await waitFor(()=>expect(discover).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button",{name:"刷新模型"}));
    await waitFor(()=>expect(discover).toHaveBeenCalledTimes(2));
    expect((screen.getByLabelText("模型") as HTMLSelectElement).value).toBe("deepseek-v4-flash");
    expect(screen.getByText(/当前选择不在本次列表中/)).toBeTruthy();
  });

  it("automatically scans saved credentials and preserves an existing model selection", async () => {
    const discover = vi.fn().mockResolvedValue({ok:true,value:[
      {id:"deepseek-new",displayName:"deepseek-new",source:"live"},
    ]});
    render(<ProviderSetup {...props(discover)} activeModel={{providerId:"deepseek",
      modelId:"deepseek-v4-flash",capability:"ready"}} />);
    await waitFor(()=>expect(discover).toHaveBeenCalledTimes(1), {timeout:2000});
    expect((screen.getByLabelText("模型") as HTMLSelectElement).value).toBe("deepseek-v4-flash");
    expect(await screen.findByText(/实时列表.*1/)).toBeTruthy();
    expect(screen.getByRole("option",{name:"deepseek-new"})).toBeTruthy();
  });

  it("labels fallback explicitly and does not scan without credentials", async () => {
    const user = userEvent.setup();
    const discover = vi.fn().mockResolvedValue({ok:true,value:[
      {id:"deepseek-flash",displayName:"deepseek-flash",source:"fallback"},
    ]});
    render(<ProviderSetup {...props(discover)} providers={[{...provider,credentialStatus:"missing"}]} />);
    expect(discover).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button",{name:"刷新模型"}));
    expect(await screen.findByText(/备用列表/)).toBeTruthy();
    expect(screen.queryByText(/实时列表/)).toBeNull();
  });

  it("a live empty list stays empty apart from the unchanged selection", async () => {
    render(<ProviderSetup {...props()} />);
    expect(await screen.findByText(/未返回可用模型/,{},{timeout:2000})).toBeTruthy();
    expect(screen.queryByRole("option",{name:"deepseek-v4-flash"})).toBeNull();
    expect((screen.getByLabelText("模型") as HTMLSelectElement).value).toBe("deepseek-flash");
  });

  it("ignores a response belonging to a previous provider", async () => {
    let finish!: (value:DesktopResult<readonly DesktopModelOption[]>)=>void;
    const discover = vi.fn().mockImplementation(()=>new Promise((resolve)=>{finish=resolve;}));
    const view=render(<ProviderSetup {...props(discover)} />);
    await waitFor(()=>expect(discover).toHaveBeenCalledTimes(1), {timeout:2000});
    view.rerender(<ProviderSetup {...props(discover)} providers={[
      {...provider,id:"kimi-cn",displayName:"Kimi",credentialStatus:"missing",fallbackModelIds:["kimi-default"]},
    ]} />);
    finish({ok:true,value:[{id:"wrong-provider-model",displayName:"wrong-provider-model",source:"live"}]});
    await waitFor(()=>expect((screen.getByLabelText("模型") as HTMLSelectElement).value).toBe("kimi-default"));
    expect(screen.queryByRole("option",{name:"wrong-provider-model"})).toBeNull();
  });
});
