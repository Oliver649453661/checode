const { withMainApplication } = require("expo/config-plugins");

const START_REACT_ANCHORS = [
  "    loadReactNative(this)",
  "    ApplicationLifecycleDispatcher.onApplicationCreate(this)",
];

const SOCKET_CONFIG = `    com.facebook.react.modules.websocket.WebSocketModule.setCustomClientBuilder { builder ->
      builder.minWebSocketMessageToCompress(Long.MAX_VALUE)
    }`;

// OkHttp can close a WebSocket deflater while writing during disconnect; skip outbound compression only.
module.exports = function withAndroidWebSocketWrites(config) {
  return withMainApplication(config, (nextConfig) => {
    const { contents, language } = nextConfig.modResults;
    if (language !== "kt") {
      throw new Error("withAndroidWebSocketWrites: MainApplication must be Kotlin.");
    }
    if (contents.includes("minWebSocketMessageToCompress(Long.MAX_VALUE)")) {
      return nextConfig;
    }
    const anchor = START_REACT_ANCHORS.find((candidate) => contents.includes(candidate));
    if (!anchor) {
      throw new Error(
        "withAndroidWebSocketWrites: could not locate React startup anchor in MainApplication.kt.",
      );
    }
    nextConfig.modResults.contents = contents.replace(anchor, `${SOCKET_CONFIG}\n${anchor}`);
    return nextConfig;
  });
};
