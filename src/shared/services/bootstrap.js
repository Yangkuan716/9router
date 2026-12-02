import initializeApp from "./initializeApp.js";
import { ensureOutboundProxyInitialized } from "@/lib/network/initOutboundProxy";

// Share the in-flight initialization across instrumentation reloads.
export function bootstrapApp() {
  if (!global.__appBootstrapPromise) {
    const startup = (async () => {
      await ensureOutboundProxyInitialized();
      await initializeApp();
      console.log("[Bootstrap] background services scheduled");
    })();
    global.__appBootstrapPromise = startup;
    startup.catch((error) => {
      if (global.__appBootstrapPromise === startup) global.__appBootstrapPromise = null;
      console.error("[Bootstrap] init failed:", error);
    });
  }
  return global.__appBootstrapPromise;
}
