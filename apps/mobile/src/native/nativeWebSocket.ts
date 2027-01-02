import * as Socket from "effect/socket/Socket";

import { requireOptionalNativeModule } from "expo";
import { AppState } from "react-native";
import { layerFromModule, type NativeModule } from "./nativeWebSocketClient";

const direct = requireOptionalNativeModule<NativeModule>("CheDirectSocket");
const native = direct?.connectWithHeaders
  ? direct
  : requireOptionalNativeModule<NativeModule>("CheWebSocket");
export const directDpopNetwork = () =>
  AppState.currentState === "active" && direct?.connectWithHeaders
    ? (direct.network?.() ?? null)
    : null;

// Dev clients built before the matching native module shipped keep their original transport.
export const layer =
  native?.connect || native?.connectWithHeaders
    ? layerFromModule(native)
    : Socket.layerWebSocketConstructorGlobal;
