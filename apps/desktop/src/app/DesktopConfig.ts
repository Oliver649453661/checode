import { CHE_DATA_HOME_ENV_KEYS } from "@cheche/shared/DataHome";
import { OtlpHeadersFromString, OtlpProtocol } from "@cheche/shared/observability";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Option from "effect/Option";

const trimNonEmptyOption = (value: string): Option.Option<string> => {
  const trimmed = value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
};

export const trimmedString = (name: string) =>
  Config.String(name).pipe(Config.option, Config.map(Option.flatMap(trimNonEmptyOption)));

const optionalBoolean = (name: string) =>
  Config.Boolean(name).pipe(Config.option, Config.map(Option.getOrElse(() => false)));

const commaSeparatedStrings = (name: string) =>
  trimmedString(name).pipe(
    Config.map(
      Option.match({
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
      }),
    ),
  );

const compactEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

export const DesktopConfig = Config.all({
  appDataDirectory: trimmedString("APPDATA"),
  xdgConfigHome: trimmedString("XDG_CONFIG_HOME"),
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  cheHome: Config.all(CHE_DATA_HOME_ENV_KEYS.map((key) => trimmedString(key))).pipe(
    Config.map(Option.firstSomeOf),
  ),
  devServerUrl: Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option),
  appUserModelIdOverride: trimmedString("CHECODE_DESKTOP_APP_USER_MODEL_ID"),
  devRemoteCheServerEntryPath: trimmedString("CHECODE_DEV_REMOTE_Che_SERVER_ENTRY_PATH"),
  configuredBackendPort: Config.Port("CHECODE_PORT").pipe(Config.option),
  commitHashOverride: trimmedString("CHECODE_COMMIT_HASH"),
  desktopLanHostOverride: trimmedString("CHECODE_DESKTOP_LAN_HOST"),
  desktopHttpsEndpointUrls: commaSeparatedStrings("CHECODE_DESKTOP_HTTPS_ENDPOINTS"),
  otlpTracesUrl: trimmedString("CHECODE_OTLP_TRACES_URL"),
  otlpMetricsUrl: trimmedString("CHECODE_OTLP_METRICS_URL"),
  otlpLogsUrl: trimmedString("CHECODE_OTLP_LOGS_URL"),
  otlpExportIntervalMs: Config.Int("CHECODE_OTLP_EXPORT_INTERVAL_MS").pipe(
    Config.withDefault(10_000),
  ),
  otlpHeaders: Config.schema(OtlpHeadersFromString, "CHECODE_OTLP_HEADERS").pipe(Config.option),
  otlpProtocol: Config.schema(OtlpProtocol, "CHECODE_OTLP_PROTOCOL").pipe(
    Config.withDefault("http/json"),
  ),
  desktopLauncherPath: trimmedString("CHECODE_DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  disableAutoUpdate: Config.Boolean("CHECODE_DISABLE_AUTO_UPDATE").pipe(
    Config.option,
    Config.map(Option.getOrElse(() => true)),
  ),
  disableAutoUpdateExplicit: Config.Boolean("CHECODE_DISABLE_AUTO_UPDATE").pipe(Config.option),
  mockUpdates: optionalBoolean("CHECODE_DESKTOP_MOCK_UPDATES"),
  mockUpdateServerPort: Config.Port("CHECODE_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(
    Config.withDefault(3000),
  ),
});

export const layerTest = (env: Readonly<Record<string, string | undefined>>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: compactEnv(env) }));
