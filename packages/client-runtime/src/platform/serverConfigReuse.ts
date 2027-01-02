import type { EnvironmentId, ServerConfig } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const MAX_RETAINED_CONFIGS = 8;

export function makeServerConfigReuse() {
  const retained = new Map<
    EnvironmentId,
    { readonly raw: string; readonly config: Option.Option<ServerConfig> }
  >();
  return {
    load: Effect.fnUntraced(function* <E, R>(
      environmentId: EnvironmentId,
      raw: string,
      decode: (raw: string) => Effect.Effect<Option.Option<ServerConfig>, E, R>,
    ) {
      const previous = retained.get(environmentId);
      const config = previous?.raw === raw ? previous.config : yield* decode(raw);
      // Reinserting keeps the map ordered from least to most recently used.
      retained.delete(environmentId);
      if (Option.isNone(config) || config.value.environment.environmentId !== environmentId) {
        return Option.none<ServerConfig>();
      }
      retained.set(environmentId, { raw, config });
      if (retained.size > MAX_RETAINED_CONFIGS) {
        const leastRecent = retained.keys().next().value;
        if (leastRecent !== undefined) retained.delete(leastRecent);
      }
      return config;
    }),
    forget: (environmentId: EnvironmentId) => {
      retained.delete(environmentId);
    },
  };
}
