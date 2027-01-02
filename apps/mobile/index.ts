// Must stay first: the render counter and behavior probe wrap the DevTools hook before any React commit.
import "./src/features/development/render-counter-entry";
import "./src/features/development/behavior-probe-entry";
// Crash reporting loads preferences, which can load GT and capture Hermes's Intl constructors.
import "./src/i18n/intl-polyfills";
import "./src/features/files/text-decoder-polyfill";
// Record errors thrown while the rest of the app loads.
import "./src/features/observability/observe";
import { registerRootComponent } from "expo";
import "react-native-gesture-handler";
import { LogBox, Platform } from "react-native";
import { featureFlags } from "react-native-screens";

import { loadConnectionTracesSetting } from "./src/features/observability/diagnosticsSetting";
import { resolveTracingConfig } from "./src/features/observability/tracing";
import { startLaunchReads } from "./src/persistence/mobile-secure-storage";

if (Platform.OS === "android") startLaunchReads();
const App = (require("./src/App") as typeof import("./src/App") | undefined)?.default;

// Start only after the runtime graph is initialized and only for builds with a trace relay.
if (resolveTracingConfig() !== null) void loadConnectionTracesSetting();

// Enables iOS FormSheet sizing for nested native stacks in non-fitToContents sheets.
featureFlags.experiment.synchronousScreenUpdatesEnabled = true;

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  LogBox.ignoreAllLogs();
}

if (App) registerRootComponent(App);
