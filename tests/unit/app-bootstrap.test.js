import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { initializeApp, proxyInit } = vi.hoisted(() => ({
  initializeApp: vi.fn(async () => {}),
  proxyInit: vi.fn(async () => true),
}));

vi.mock("@/shared/services/initializeApp.js", () => ({ default: initializeApp }));
vi.mock("@/lib/network/initOutboundProxy", () => ({ ensureOutboundProxyInitialized: proxyInit }));
vi.mock("@/lib/consoleLogBuffer", () => ({ initConsoleLogCapture: vi.fn() }));
vi.mock("open-sse/providers/catalogOverride.js", () => ({ installCatalogSource: vi.fn() }));
vi.mock("@/lib/modelCatalog/sync.js", () => ({ startModelCatalogSync: vi.fn() }));

describe("server startup bootstrap", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubGlobal("__appBootstrapped", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("uses existing bootstrap once without evaluating the root layout", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    const { register } = await import("../../src/instrumentation.js");
    await register();
    expect(proxyInit).toHaveBeenCalledTimes(1);
    expect(initializeApp).toHaveBeenCalledTimes(1);
    expect(proxyInit.mock.invocationCallOrder[0]).toBeLessThan(initializeApp.mock.invocationCallOrder[0]);
    vi.resetModules();
    await (await import("../../src/instrumentation.js")).register();
    expect(initializeApp).toHaveBeenCalledTimes(1);
  });

  it.each([["nodejs", "phase-production-build"], ["edge", "phase-production-server"]])
    ("skips app bootstrap for %s in %s", async (runtime, phase) => {
      vi.stubEnv("NEXT_RUNTIME", runtime);
      vi.stubEnv("NEXT_PHASE", phase);
      await (await import("../../src/instrumentation.js")).register();
      expect(initializeApp).not.toHaveBeenCalled();
      expect(proxyInit).not.toHaveBeenCalled();
    });
});
