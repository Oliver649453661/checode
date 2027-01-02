import {
  GitRefName,
  NonBlankString,
  NonNegativeInt,
  OrchestrationV2ThreadOpens,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellJson,
  PositiveInt,
  ProviderDriverKind,
  ProviderInstanceId,
  StoredThreadTags,
  ThreadGroup,
  TrimmedNonEmptyString,
  isProviderDriverKind,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";

/** Returns the decoded JSON value, or undefined when only the codec can tell. */
type Read = (value: unknown) => unknown;

// Excludes ASCII controls/space/DEL and all ECMAScript Unicode whitespace code points.
const isNonWhitespaceEdge = (code: number): boolean =>
  (code > 0x20 && code < 0x7f) ||
  (code >= 0x00a1 && code < 0x1680) ||
  (code >= 0x3001 && code < 0xfeff);

const readTrimmed: Read = (value) => {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(value.length - 1);
  const firstOk = isNonWhitespaceEdge(first);
  const lastOk = isNonWhitespaceEdge(last);
  if (firstOk && lastOk) return value;
  if ((!firstOk && first < 0x80) || (!lastOk && last < 0x80)) return undefined;
  return value.trim().length === value.length ? value : undefined;
};

const readInt =
  (minimum: number): Read =>
  (value) =>
    Number.isSafeInteger(value) && Number(value) >= minimum ? value : undefined;

const readFinite: Read = (value) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const readDigit = (value: string, index: number): number => {
  const digit = value.charCodeAt(index) - 48;
  return digit >= 0 && digit <= 9 ? digit : -1;
};

const readDigits2 = (value: string, index: number): number => {
  const high = readDigit(value, index);
  const low = readDigit(value, index + 1);
  return high < 0 || low < 0 ? -1 : high * 10 + low;
};

const readUtc: Read = (value) => {
  if (
    typeof value !== "string" ||
    value.length !== 24 ||
    value.charCodeAt(4) !== 45 ||
    value.charCodeAt(7) !== 45 ||
    value.charCodeAt(10) !== 84 ||
    value.charCodeAt(13) !== 58 ||
    value.charCodeAt(16) !== 58 ||
    value.charCodeAt(19) !== 46 ||
    value.charCodeAt(23) !== 90
  ) {
    return undefined;
  }
  const yearHigh = readDigits2(value, 0);
  const yearLow = readDigits2(value, 2);
  const month = readDigits2(value, 5);
  const day = readDigits2(value, 8);
  const hour = readDigits2(value, 11);
  const minute = readDigits2(value, 14);
  const second = readDigits2(value, 17);
  const msHigh = readDigits2(value, 20);
  const msLow = readDigit(value, 22);
  // Years < 100 defer to the codec because Date.UTC maps 0..99 into 1900..1999.
  if (
    yearHigh < 1 ||
    yearLow < 0 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59 ||
    msHigh < 0 ||
    msLow < 0
  ) {
    return undefined;
  }
  return DateTime.makeUnsafe(
    Date.UTC(yearHigh * 100 + yearLow, month - 1, day, hour, minute, second, msHigh * 10 + msLow),
  );
};

// Cache validated driver/instance slugs across multi-provider rows without unbounded growth.
const knownDrivers = new Set<unknown>();
const MAX_KNOWN_DRIVERS = 64;
const readDriver: Read = (value) => {
  if (!knownDrivers.has(value)) {
    if (!isProviderDriverKind(value)) return undefined;
    if (knownDrivers.size < MAX_KNOWN_DRIVERS) knownDrivers.add(value);
  }
  return value;
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function ownKeyCount(value: Readonly<Record<string, unknown>>): number {
  let ownKeys = 0;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    for (const _key in value) ownKeys++;
  } else {
    ownKeys = Object.keys(value).length;
  }
  return ownKeys;
}

const THREAD_GROUP_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const THREAD_GROUP_NAME_PATTERN = /^[^\p{Cc}]+$/u;
const readThreadGroup: Read = (value) => {
  if (!isRecord(value)) return undefined;
  const id = value.id;
  const name = readTrimmed(value.name);
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id.length > 64 ||
    !THREAD_GROUP_ID_PATTERN.test(id) ||
    typeof name !== "string" ||
    name.length > 80 ||
    !THREAD_GROUP_NAME_PATTERN.test(name) ||
    ownKeyCount(value) !== 2
  ) {
    return undefined;
  }
  return { id, name };
};

const readStoredThreadTags: Read = (value) => {
  if (!Array.isArray(value)) return undefined;
  const decoded: Array<string> = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== "string") return undefined;
    decoded.push(item);
  }
  return decoded;
};

const readThreadOpens: Read = (value) => {
  if (!isRecord(value)) return undefined;
  const openedAt = value.openedAt;
  const score = value.score;
  const picks = value.picks;
  if (
    typeof openedAt !== "number" ||
    !Number.isFinite(openedAt) ||
    typeof score !== "number" ||
    !Number.isFinite(score) ||
    score < 0 ||
    !Array.isArray(picks) ||
    picks.length > 3
  ) {
    return undefined;
  }
  let expectedKeys = 3;
  const hasScoredAt = Object.hasOwn(value, "scoredAt");
  const scoredAt = hasScoredAt ? value.scoredAt : undefined;
  if (hasScoredAt) {
    if (typeof scoredAt !== "number" || !Number.isFinite(scoredAt)) return undefined;
    expectedKeys = 4;
  }
  if (ownKeyCount(value) !== expectedKeys) return undefined;
  const decodedPicks: Array<{ query: string; at: number }> = [];
  for (let i = 0; i < picks.length; i++) {
    const pick = picks[i];
    if (!isRecord(pick)) return undefined;
    const query = pick.query;
    const at = pick.at;
    if (
      typeof query !== "string" ||
      query.length > 32 ||
      typeof at !== "number" ||
      !Number.isFinite(at) ||
      ownKeyCount(pick) !== 2
    ) {
      return undefined;
    }
    decodedPicks.push({ query, at });
  }
  return hasScoredAt
    ? { openedAt, scoredAt: scoredAt as number, score, picks: decodedPicks }
    : { openedAt, score, picks: decodedPicks };
};

const readLenientThreadOpens: Read = (value) => (value === null ? null : readThreadOpens(value));

const readProviderInstanceHistory: Read = (value) => {
  if (!Array.isArray(value)) return undefined;
  const decoded: Array<unknown> = [];
  for (let i = 0; i < value.length; i++) {
    const item = readDriver(value[i]);
    if (item === undefined) return undefined;
    decoded.push(item);
  }
  return decoded;
};

function propertyFieldReaders(
  schema: Schema.Top,
  field: string,
  read: Read,
): Array<readonly [SchemaAST.AST, Read]> {
  const entries: Array<readonly [SchemaAST.AST, Read]> = [];
  if (schema.ast._tag !== "Objects") return entries;
  const signature = schema.ast.propertySignatures.find((prop) => prop.name === field);
  if (signature === undefined) return entries;
  entries.push([signature.type, read]);
  if (signature.type._tag === "Union") {
    for (const member of signature.type.types) {
      if (member._tag !== "Undefined" && member._tag !== "Null" && member.encoding !== undefined) {
        entries.push([member, read]);
      }
    }
  }
  return entries;
}

// Starts with the leaves whose check or transformation the AST alone does not describe.
const readers = new Map<SchemaAST.AST, Read | undefined>([
  // A brand keeps its schema's AST, so this also reads every entity id.
  [TrimmedNonEmptyString.ast, readTrimmed],
  [NonBlankString.ast, readTrimmed],
  [GitRefName.ast, readTrimmed],
  [ProviderDriverKind.ast, readDriver],
  [ProviderInstanceId.ast, readDriver],
  [
    Schema.NonEmptyString.ast,
    (value) => (typeof value === "string" && value !== "" ? value : undefined),
  ],
  [Schema.Int.ast, readInt(Number.MIN_SAFE_INTEGER)],
  [NonNegativeInt.ast, readInt(0)],
  [PositiveInt.ast, readInt(1)],
  [Schema.Finite.ast, readFinite],
  [Schema.DateTimeUtcFromString.ast, readUtc],
  [StoredThreadTags.ast, readStoredThreadTags],
  [ThreadGroup.ast, readThreadGroup],
  [OrchestrationV2ThreadOpens.ast, readThreadOpens],
  ...propertyFieldReaders(OrchestrationV2ThreadShellJson, "opens", readLenientThreadOpens),
  ...propertyFieldReaders(OrchestrationV2ThreadShell, "opens", readLenientThreadOpens),
  ...propertyFieldReaders(
    OrchestrationV2ThreadShellJson,
    "providerInstanceHistory",
    readProviderInstanceHistory,
  ),
  ...propertyFieldReaders(
    OrchestrationV2ThreadShell,
    "providerInstanceHistory",
    readProviderInstanceHistory,
  ),
]);

function structReader(
  ast: SchemaAST.Objects,
  fieldReaders?: Readonly<Record<string, Read>>,
): Read | undefined {
  if (ast.indexSignatures.length > 0) return undefined;
  const readFields = () =>
    ast.propertySignatures.map(({ name, type }) => ({
      name: String(name),
      // A key with an encoding can have a decoding default, which only the codec fills in.
      optional: type.context?.isOptional === true && type.encoding === undefined,
      read: fieldReaders?.[String(name)] ?? readerFor(type),
    }));
  // Built on first use, so startup does not pay for item types no cached thread holds.
  let fields: ReturnType<typeof readFields> | undefined;
  return (value) => {
    if (!isRecord(value)) return undefined;
    fields ??= readFields();
    let decoded: Record<string, unknown> | undefined;
    let count = 0;
    for (let i = 0; i < fields.length; i++) {
      const { name, optional, read } = fields[i]!;
      const encoded = Object.hasOwn(value, name) ? value[name] : undefined;
      if (encoded === undefined) {
        if (optional) continue;
        return undefined;
      }
      const field = read?.(encoded);
      if (field === undefined) return undefined;
      if (field !== encoded) {
        decoded ??= { ...value };
        decoded[name] = field;
      }
      count++;
    }
    // The codec decides what to do with keys the schema does not name.
    if (count !== ownKeyCount(value)) return undefined;
    return decoded ?? { ...value };
  };
}

function arrayReader(ast: SchemaAST.Arrays): Read | undefined {
  const [element, ...others] = ast.rest;
  if (element === undefined || others.length > 0 || ast.elements.length > 0) return undefined;
  const read = readerFor(element);
  return (value) => {
    if (!Array.isArray(value)) return undefined;
    const decoded: Array<unknown> = [];
    for (const encoded of value) {
      const item = read?.(encoded);
      if (item === undefined) return undefined;
      decoded.push(item);
    }
    return decoded;
  };
}

/** Reads literals with at most one other member, or structs told apart by their `type`. */
function unionReader(ast: SchemaAST.Union): Read | undefined {
  const literals = new Set<unknown>();
  const others: Array<SchemaAST.AST> = [];
  for (const member of ast.types) {
    if (member.encoding !== undefined || member.checks !== undefined) others.push(member);
    else if (member._tag === "Null") literals.add(null);
    else if (member._tag === "Literal") literals.add(member.literal);
    // JSON has no undefined, so that member never matches.
    else if (member._tag !== "Undefined") others.push(member);
  }
  const [other] = others;
  if (other === undefined) return (value) => (literals.has(value) ? value : undefined);
  if (others.length === 1) {
    const read = readerFor(other);
    if (!read) return undefined;
    if (literals.size === 1) {
      const literal = literals.values().next().value;
      return (value) => (value === literal ? value : read(value));
    }
    return (value) => (literals.has(value) ? value : read(value));
  }
  if (literals.size > 0) return undefined;
  const byType = new Map<unknown, Read | undefined>();
  for (const member of others) {
    if (member._tag !== "Objects" || member.encoding !== undefined) return undefined;
    const tag = member.propertySignatures.find(({ name }) => name === "type")?.type;
    if (tag?._tag !== "Literal" || tag.encoding !== undefined || byType.has(tag.literal)) {
      return undefined;
    }
    byType.set(tag.literal, readerFor(member));
  }
  return (value) => (isRecord(value) ? byType.get(value.type)?.(value) : undefined);
}

function readerFor(ast: SchemaAST.AST): Read | undefined {
  if (!readers.has(ast)) readers.set(ast, buildReader(ast));
  return readers.get(ast);
}

function buildReader(ast: SchemaAST.AST): Read | undefined {
  if (ast.encoding !== undefined || ast.checks !== undefined) return undefined;
  switch (ast._tag) {
    case "Unknown":
      return (value) => value;
    case "String":
      return (value) => (typeof value === "string" ? value : undefined);
    case "Number":
      return readFinite;
    case "Boolean":
      return (value) => (typeof value === "boolean" ? value : undefined);
    case "Literal":
      return (value) => (value === ast.literal ? value : undefined);
    case "Union":
      return unionReader(ast);
    case "Arrays":
      return arrayReader(ast);
    case "Objects":
      return structReader(ast);
    default:
      return undefined;
  }
}

// Fall back to the codec whenever the encoded shape is not fully recognized.
export function makeJsonRowReader<S extends Schema.Top>(
  schema: S,
  fieldReaders?: Readonly<Record<string, Read>>,
): (row: unknown) => S["Type"] | undefined {
  const { ast } = schema;
  const read =
    fieldReaders && ast._tag === "Objects" && ast.encoding === undefined && ast.checks === undefined
      ? structReader(ast, fieldReaders)
      : readerFor(ast);
  return (row) => read?.(row) as S["Type"] | undefined;
}
