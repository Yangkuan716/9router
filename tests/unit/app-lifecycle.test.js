import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cleanupProviderConnections: vi.fn(async () => {}),
  getSettings: vi.fn(async () => ({})),
  startQuotaAutoPing: vi.fn(), stopQuotaAutoPing: vi.fn(),
  startBackgroundTokenRefresh: vi.fn(), stopBackgroundTokenRefresh: vi.fn(),
  drainCodexQuotaProbes: vi.fn(), stopModelCatalogSync: vi.fn(), killCloudflared: vi.fn(), killAllBridges: vi.fn(),
  setTunnelUnexpectedExitCallback: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({ ...mocks, updateSettings: vi.fn(), getApiKeys: vi.fn() }));
vi.mock("@/lib/tunnel", () => ({
  ...mocks, enableTunnel: vi.fn(), enableTailscale: vi.fn(),
  isTunnelManuallyDisabled: vi.fn(), isTunnelReconnecting: vi.fn(), isTailscaleReconnecting: vi.fn(),
  getTunnelService: vi.fn(), getTailscaleService: vi.fn(),
  isCloudflaredRunning: vi.fn(), ensureCloudflared: vi.fn(),
  isTailscaleRunning: vi.fn(), isTailscaleRunningStrict: vi.fn(), isDaemonAlive: vi.fn(), startFunnel: vi.fn(),
  checkInternet: vi.fn(), RESTART_COOLDOWN_MS: 1000, NETWORK_SETTLE_MS: 1000,
  WATCHDOG_INTERVAL_MS: 60000, NETWORK_CHECK_INTERVAL_MS: 60000, VIRTUAL_IFACE_REGEX: /virtual/,
}));
vi.mock("@/mitm/manager", () => ({ getMitmStatus: vi.fn(), startMitm: vi.fn(), loadEncryptedPassword: vi.fn(), initDbHooks: vi.fn(), restoreToolDNS: vi.fn(), removeAllDNSEntriesSync: vi.fn() }));
vi.mock("@/lib/mitmAliasCache", () => ({ syncToJson: vi.fn() }));
vi.mock("@/lib/mcp/stdioSseBridge", () => ({ killAllBridges: mocks.killAllBridges }));
vi.mock("@/lib/modelCatalog/sync.js", () => ({ stopModelCatalogSync: mocks.stopModelCatalogSync }));
vi.mock("@/shared/services/quotaAutoPing", () => ({ startQuotaAutoPing: mocks.startQuotaAutoPing, stopQuotaAutoPing: mocks.stopQuotaAutoPing }));
vi.mock("@/sse/services/codexQuota.js", () => ({ drainCodexQuotaProbes: mocks.drainCodexQuotaProbes }));
vi.mock("@/sse/services/backgroundTokenRefresh.js", () => ({ startBackgroundTokenRefresh: mocks.startBackgroundTokenRefresh, stopBackgroundTokenRefresh: mocks.stopBackgroundTokenRefresh }));

describe("application lifecycle", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("__appSingleton", undefined);
    vi.spyOn(process, "on").mockImplementation(() => process);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("starts the deferred services once and honors enabled auto ping", async () => {
    mocks.getSettings.mockResolvedValue({ claudeAutoPing: { connections: { test: true } } });
    const { initializeApp, stopApp } = await import("../../src/shared/services/initializeApp.js");
    await initializeApp();
    await initializeApp();
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.cleanupProviderConnections).toHaveBeenCalledTimes(1);
    expect(mocks.startQuotaAutoPing).toHaveBeenCalledTimes(1);
    expect(mocks.startBackgroundTokenRefresh).toHaveBeenCalledTimes(1);
    await stopApp();
    expect(mocks.stopQuotaAutoPing).toHaveBeenCalledTimes(1);
    expect(mocks.stopBackgroundTokenRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.stopModelCatalogSync).toHaveBeenCalledTimes(1);
    expect(mocks.drainCodexQuotaProbes).toHaveBeenCalledTimes(1);
    expect(mocks.killCloudflared).toHaveBeenCalledTimes(1);
  });

  it("cancels pending startup during shutdown", async () => {
    mocks.getSettings.mockResolvedValue({});
    const { initializeApp, stopApp } = await import("../../src/shared/services/initializeApp.js");
    await initializeApp();
    await stopApp();
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.cleanupProviderConnections).not.toHaveBeenCalled();
    expect(mocks.startBackgroundTokenRefresh).not.toHaveBeenCalled();
  });
});
