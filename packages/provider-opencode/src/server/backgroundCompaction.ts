import { compareSemverVersions, parseSemver } from "@cheche/shared/semver";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const Config = Schema.Record(Schema.String, Schema.Unknown);
const decodeConfig = Schema.decodeUnknownOption(Schema.fromJsonString(Config));
const encodeConfig = Schema.encodeSync(Schema.fromJsonString(Config));
const isConfig = Schema.is(Config);

/** OpenCode 2.3.1+ defaults to background compaction. Preserve explicit choices when opted in. */
export function openCodeBackgroundCompactionConfig(input: {
  readonly enabled: boolean;
  readonly version?: string | undefined;
  readonly content?: string | undefined;
}): string | undefined {
  if (
    input.enabled ||
    !input.version ||
    !parseSemver(input.version) ||
    compareSemverVersions(input.version, "2.3.1") < 0
  )
    return undefined;
  const parsed = Option.getOrUndefined(decodeConfig(input.content?.trim() || "{}"));
  if (!parsed || (parsed.compaction !== undefined && !isConfig(parsed.compaction)))
    return undefined;
  return encodeConfig({ ...parsed, compaction: { ...parsed.compaction, background: false } });
}
