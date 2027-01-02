import { errorDisplayMessage } from "./errors/translatable.ts";
import {
  isSecretReference,
  SecretReference,
  secretRequestPageUrl,
  type OrchestrationV2TurnItem,
  type SecretProviderId,
  type SecretRequestAnswerInput,
  type ServerConfig,
  type ServerSettings,
  type SettingsSecretValue,
} from "@cheche/contracts";
import { builtInSecretProviderDefinitions } from "@cheche/secret-provider-definitions/registry";
import { textDirection, type TextDirection } from "@cheche/shared/textDirection";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mFallback, msg, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type SecretRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "secret_request" }
>;

/** A `file` request lets the agent's commands read the value, so its card must not promise more. */
export const secretRequestPrivacyNote = (
  item: Pick<SecretRequestItem, "delivery" | "fields">,
  resolve: M = mFallback,
) =>
  item.delivery !== "file"
    ? resolve(msg("Stored securely, never shown to the agent"))
    : item.fields === undefined
      ? resolve(
          msg("Kept out of chat, in a private file this agent's commands can read for 24 hours"),
        )
      : resolve(
          msg("Kept out of chat, in private files this agent's commands can read for 24 hours"),
        );
const SECRET_REQUEST_DEFAULT_PLACEHOLDER = msg("Paste the secret");

export interface SecretRequestInput {
  /** Key in the card's values: the field name, or "" for a request without fields. */
  readonly key: string;
  readonly label: string;
  /** Read from the agent's own words so "(optional)" does not skew direction. */
  readonly labelDirection: TextDirection | undefined;
  readonly placeholder: string;
  /** Masked, with a toggle to show it. */
  readonly secret: boolean;
}

export function secretRequestInputs(
  item: Pick<SecretRequestItem, "label" | "placeholder" | "fields">,
  resolve: M = mFallback,
): ReadonlyArray<SecretRequestInput> {
  if (item.fields === undefined) {
    return [
      {
        key: "",
        label: item.label,
        labelDirection: textDirection(item.label),
        placeholder: item.placeholder ?? resolve(SECRET_REQUEST_DEFAULT_PLACEHOLDER),
        secret: true,
      },
    ];
  }
  return item.fields.map((field) => ({
    key: field.name,
    label: field.label,
    labelDirection: textDirection(field.label),
    placeholder: field.placeholder ?? "",
    secret: field.secret !== false,
  }));
}

// Backticks, <angle brackets> and markdown link targets (balanced parentheses allowed) keep their
// exact text; a bare link drops trailing sentence punctuation.
const REASON_LINK =
  /`(https?:\/\/[^`\s]+)`|<(https?:\/\/[^>\s]+)>|\]\((https?:\/\/(?:[^()\s]|\([^()\s]*\))+)\)|(https?:\/\/(?:[^\s<>"'`[\]]|\[[^\s<>"'`[\]]*\])+)/giu;
/** Drops trailing sentence punctuation; a `)` stays when the link opened a matching `(`. */
function trimPunctuation(link: string): string {
  let end = link.length;
  while (end > 0 && ".,;:!?)".includes(link[end - 1]!)) {
    const kept = link.slice(0, end);
    if (link[end - 1] === ")" && kept.split("(").length > kept.split(")").length - 1) break;
    end -= 1;
  }
  return link.slice(0, end);
}

/** Drops a closing `*` or `_` run only when the same run opened emphasis before the link and is still open. */
function trimEmphasis(link: string, before: string) {
  const run = /(\*{1,3}|_{1,3})$/u.exec(link)?.[1];
  if (run === undefined) return link;
  const escaped = run.replaceAll("*", "\\*");
  // Nested emphasis (`**_url_**`) opens one run right after another.
  const opener = [...before.matchAll(new RegExp(`(?:^|[\\s(*_])${escaped}(?=\\S|$)`, "gu"))].at(-1);
  if (opener === undefined) return link;
  const closed = new RegExp(`\\S${escaped}(?:[\\s.,;:!?)]|$)`, "u").test(
    before.slice(opener.index + opener[0].length),
  );
  return closed ? link : trimPunctuation(link.slice(0, -run.length));
}

/** The one distinct http(s) link in `reason`, for agents that put it there instead of in `url`. */
function reasonLink(reason: string): string | undefined {
  const raw = Array.from(reason.matchAll(REASON_LINK), (match) => {
    const [, ticked, angled, target, bare] = match;
    if (bare === undefined) return ticked ?? angled ?? target ?? "";
    const before = reason.slice(0, match.index);
    let link = trimPunctuation(bare);
    for (let next = trimEmphasis(link, before); next !== link; next = trimEmphasis(link, before)) {
      link = next;
    }
    return link;
  });
  // Two spellings of one page (`https://a.dev` and `https://a.dev/`) count once.
  const links = new Set(raw.map((link) => secretRequestPageUrl(link)?.href ?? link));
  return links.size === 1 ? [...links][0] : undefined;
}

/** Only http(s), so an agent cannot make the card open another scheme. */
export function secretRequestLink(item: Pick<SecretRequestItem, "url" | "reason">) {
  const raw = item.url ?? reasonLink(item.reason);
  const url = raw === undefined ? null : secretRequestPageUrl(raw);
  return url === null ? null : { href: url.href, host: url.host };
}

export type SecretRequestDisplay =
  | { readonly kind: "pending" }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "saved" | "declined" | "ended";
      readonly label: string;
    };

const PENDING_DISPLAY: SecretRequestDisplay = { kind: "pending" };

/**
 * `visibility` is the projected row's: a request inherited from another
 * thread (a fork) can only be answered where it was asked.
 */
export function secretRequestDisplay(
  item: Pick<SecretRequestItem, "secretStatus">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mFallback,
): SecretRequestDisplay {
  switch (item.secretStatus) {
    case "pending":
      return visibility === "local"
        ? PENDING_DISPLAY
        : {
            kind: "pending-elsewhere",
            label: resolve(msg("Waiting for an answer in the original thread")),
          };
    case "saved":
      return {
        kind: "answered",
        outcome: "saved",
        label: resolve(msg("Saved securely and kept private")),
      };
    case "declined":
      return { kind: "answered", outcome: "declined", label: resolve(msg("Declined")) };
    case "cancelled":
      return { kind: "answered", outcome: "ended", label: resolve(msg("Request ended")) };
  }
}

/** A configured secret provider a pending card can read its answer from. */
export interface SecretRequestSource {
  readonly id: SecretProviderId;
  readonly label: string;
  readonly isReference: (reference: string) => boolean;
  readonly referencePlaceholder: string;
  readonly invalidReferenceMessage: string;
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];

// Secret provider packages author this text in English; the same English, translatable here.
const INVALID_REFERENCE_MESSAGES: ReadonlyMap<string, string | Msg> = new Map([
  [
    "Use a 1Password reference like op://vault/item/field.",
    msg`Use a 1Password reference like ${{ example: "op://vault/item/field" }}.`,
  ],
]);

/** A secret provider's `invalidReferenceMessage` in the UI language when it is a known one. */
export function invalidSecretReferenceText(message: string, resolve: M = mFallback): string {
  const translated = INVALID_REFERENCE_MESSAGES.get(message);
  return translated === undefined ? message : resolve(translated);
}
const decodeConfigByKind = new Map(
  builtInSecretProviderDefinitions.definitions.map((definition) => [
    definition.kind,
    Schema.decodeUnknownOption(definition.configSchema),
  ]),
);

/** Empty unless the server accepts reference answers; providers this build cannot read are left out. */
export function secretRequestSources(
  config: Pick<ServerConfig, "secretRequestReferences"> | null | undefined,
  providers: ServerSettings["secretProviders"],
  resolve: M = mFallback,
): ReadonlyArray<SecretRequestSource> {
  if (config?.secretRequestReferences !== true) return NO_SOURCES;
  return configuredSecretSources(providers, resolve);
}

export function configuredSecretSources(
  providers: ServerSettings["secretProviders"],
  resolve: M = mFallback,
): ReadonlyArray<SecretRequestSource> {
  return (Object.keys(providers) as Array<SecretProviderId>).flatMap((id) => {
    const provider = providers[id];
    const definition =
      provider === undefined ? undefined : builtInSecretProviderDefinitions.find(provider.kind);
    if (
      provider === undefined ||
      definition === undefined ||
      decodeConfigByKind.get(definition.kind)?.(provider.config)._tag !== "Some"
    ) {
      return [];
    }
    return [
      {
        id,
        label: provider.label,
        isReference: definition.isReference,
        referencePlaceholder: definition.referencePlaceholder,
        invalidReferenceMessage: invalidSecretReferenceText(
          definition.invalidReferenceMessage,
          resolve,
        ),
      },
    ];
  });
}

const decodeSecretReference = Schema.decodeUnknownOption(SecretReference);

/** The reference `text` names, or undefined when it is not `source`'s syntax. */
export function secretRequestReference(
  source: SecretRequestSource,
  text: string,
): SecretReference | undefined {
  const decoded = decodeSecretReference({ provider: source.id, reference: text.trim() });
  return Option.isSome(decoded) && source.isReference(decoded.value.reference)
    ? decoded.value
    : undefined;
}

/** Whether a setting on this environment can name a secret provider reference instead of a value. */
const supportsSecretReferences = (
  config: Pick<ServerConfig, "featureFlags" | "secretReferences"> | null | undefined,
): boolean => config?.featureFlags?.secretProviders === true && config.secretReferences === true;

/** Sources a secret setting can pick; a saved reference whose provider is gone keeps its own entry. */
export function settingSecretSources(
  config: Pick<ServerConfig, "featureFlags" | "secretReferences" | "settings"> | null | undefined,
  saved: string | SecretReference | undefined,
  resolve: M = mFallback,
): ReadonlyArray<SecretRequestSource> {
  const sources =
    config && supportsSecretReferences(config)
      ? configuredSecretSources(config.settings.secretProviders, resolve)
      : [];
  if (!isSecretReference(saved) || sources.some((source) => source.id === saved.provider)) {
    return sources;
  }
  return [
    ...sources,
    {
      id: saved.provider,
      label: saved.provider,
      isReference: () => true,
      referencePlaceholder: "",
      invalidReferenceMessage: resolve(msg("Enter a valid secret reference.")),
    },
  ];
}

/** A secret setting's form. A stored value never fills it: the client does not have one. */
export interface SecretSettingDraft {
  /** Null types the value in directly. */
  readonly sourceId: SecretProviderId | null;
  readonly text: string;
}

export const secretSettingDraft = (
  saved: string | SecretReference | undefined,
): SecretSettingDraft =>
  isSecretReference(saved)
    ? { sourceId: saved.provider, text: saved.reference }
    : { sourceId: null, text: "" };

/** Nothing was typed, so a stored value stays. Only spaces count as nothing. */
export const isBlankSecretDraft = (draft: SecretSettingDraft): boolean =>
  draft.sourceId === null && draft.text.trim() === "";

/** What the draft saves, or undefined when its text is not the picked source's syntax. */
export function secretSettingDraftValue(
  draft: SecretSettingDraft,
  sources: ReadonlyArray<SecretRequestSource>,
): string | SecretReference | undefined {
  if (draft.sourceId === null) return draft.text;
  const source = sources.find((candidate) => candidate.id === draft.sourceId);
  return source && secretRequestReference(source, draft.text);
}

interface SavedSecret {
  readonly url: string;
  readonly secret: SettingsSecretValue;
}

/** What a form sends for an entry's secret, which is bound to the entry's address. */
export interface SecretForUrl {
  readonly value: SettingsSecretValue;
  /** A stored value is kept unless another is entered. */
  readonly stored: boolean;
  /** A secret is saved for another address, so it isn't sent to this one. */
  readonly leftBehind: boolean;
  /** `entered` is the saved reference, which the server would clear. */
  readonly refused: boolean;
}

/**
 * The secret to send when an entry is saved with `url`, given what was entered in its form. The
 * server sends a saved secret only to the address it was saved for and clears it when that
 * changes, so the form asks again instead of losing it silently.
 */
export function secretForUrl(
  saved: SavedSecret | null,
  url: string,
  entered: SettingsSecretValue,
): SecretForUrl {
  const moved = saved !== null && saved.url !== url;
  // A stored value arrives as a marker, and sending the marker back keeps it.
  const kept = saved !== null && !moved && typeof saved.secret === "string" ? saved.secret : "";
  return {
    value: entered === "" ? kept : entered,
    stored: kept !== "",
    leftBehind: moved && saved.secret !== "",
    refused:
      moved &&
      isSecretReference(entered) &&
      isSecretReference(saved.secret) &&
      entered.provider === saved.secret.provider &&
      entered.reference === saved.secret.reference,
  };
}

/**
 * `secretForUrl` for a form that saves to several environments. It can't show the reference each
 * one has, so entering nothing keeps that too.
 */
export const secretForUrlOrSaved = (
  saved: SavedSecret | null,
  url: string,
  entered: SettingsSecretValue,
): SecretForUrl =>
  secretForUrl(saved, url, entered === "" && saved?.url === url ? saved.secret : entered);

/** A card value by input key. Own keys only: a field may be named `constructor`. */
export const secretRequestValue = (values: Readonly<Record<string, string>>, key: string) =>
  Object.hasOwn(values, key) ? (values[key] ?? "") : "";

export type SecretRequestReply =
  /** Keyed by `SecretRequestInput.key`. */
  | { readonly type: "save"; readonly values: Readonly<Record<string, string>> }
  /** Single-value cards only: the server reads it through `source`. */
  | { readonly type: "reference"; readonly source: SecretRequestSource; readonly reference: string }
  | { readonly type: "decline" };

/** Null until every input has a value, or while a reference is not `source`'s syntax. */
export function secretRequestAnswerInput(
  item: Pick<SecretRequestItem, "id" | "threadId" | "label" | "placeholder" | "fields">,
  answer: SecretRequestReply,
): SecretRequestAnswerInput | null {
  const base = { threadId: item.threadId, turnItemId: item.id };
  if (answer.type === "decline") return { ...base, answer: { type: "decline" } };
  if (answer.type === "reference") {
    const reference =
      item.fields === undefined
        ? secretRequestReference(answer.source, answer.reference)
        : undefined;
    return reference === undefined ? null : { ...base, answer: { type: "reference", reference } };
  }
  const entries = secretRequestInputs(item).map(
    (input) => [input.key, secretRequestValue(answer.values, input.key).trim()] as const,
  );
  if (entries.some(([, value]) => value.length === 0)) return null;
  if (item.fields === undefined) {
    return { ...base, answer: { type: "save", secret: entries[0]?.[1] ?? "" } };
  }

  return { ...base, answer: { type: "save", values: Object.fromEntries(entries) } };
}

const USER_FACING_FAILURE_TAGS = new Set(["SecretRequestError", "EnvironmentAuthorizationError"]);

/**
 * Only known server errors pass their message through: anything else (transport or encoding
 * failures) gets the generic copy, so the typed value can never surface in the UI.
 */
export function secretRequestFailureMessage(failure: unknown, resolve: M = mFallback): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    typeof failure._tag === "string" &&
    USER_FACING_FAILURE_TAGS.has(failure._tag) &&
    "message" in failure &&
    typeof failure.message === "string" &&
    failure.message.trim().length > 0
  ) {
    return errorDisplayMessage(failure, resolve) ?? failure.message;
  }
  return resolve(msg("Could not answer the request. Try again."));
}

function pastedKeyShape(
  name: string,
  prefix: RegExp,
  token: RegExp,
  body: "alnum" | "letters" | null = "alnum",
) {
  // Group 1 is the documented prefix. Group 2, if present, is the random part.
  return { name, prefix, pattern: new RegExp(`^(${prefix.source})${token.source}$`), body };
}

// Paste detection requires the whole token, including its documented length.
const PASTED_KEY_SHAPES = [
  pastedKeyShape("OPENROUTER_API_KEY", /sk-or-v1-/, /[0-9a-f]{64}/, null),
  pastedKeyShape("ANTHROPIC_API_KEY", /sk-ant-(?:api03|admin01)-/, /([A-Za-z0-9_-]{93})AA/),
  pastedKeyShape("CLAUDE_CODE_OAUTH_TOKEN", /sk-ant-oat01-/, /[A-Za-z0-9_-]{80,120}/),
  pastedKeyShape(
    "OPENAI_API_KEY",
    /sk-(?:proj|svcacct|admin)-/,
    /(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})T3BlbkFJ(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})/,
  ),
  pastedKeyShape("OPENAI_API_KEY", /sk-/, /[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}/),
  pastedKeyShape("GITHUB_TOKEN", /gh[pousr]_/, /[A-Za-z0-9]{36}/),
  pastedKeyShape("GITHUB_TOKEN", /github_pat_/, /[A-Za-z0-9]{22}_[A-Za-z0-9]{59}/),
  pastedKeyShape("GOOGLE_API_KEY", /AIza/, /[0-9A-Za-z_-]{35}/),
  pastedKeyShape("GROQ_API_KEY", /gsk_/, /[A-Za-z0-9]{52}/),
  pastedKeyShape("XAI_API_KEY", /xai-/, /[A-Za-z0-9]{80}/),
  pastedKeyShape("HF_TOKEN", /hf_/, /[A-Za-z]{34}/, "letters"),
  pastedKeyShape("PERPLEXITY_API_KEY", /pplx-/, /[A-Za-z0-9]{48}/),
  pastedKeyShape("REPLICATE_API_TOKEN", /r8_/, /[A-Za-z0-9]{37}/),
  pastedKeyShape("STRIPE_SECRET_KEY", /(?:sk|rk)_(?:live|test)_/, /[A-Za-z0-9]{24,247}/),
  pastedKeyShape("NPM_TOKEN", /npm_/, /[A-Za-z0-9]{36}/),
  pastedKeyShape("LINEAR_API_KEY", /lin_api_/, /[A-Za-z0-9]{40}/),
  pastedKeyShape("SENDGRID_API_KEY", /SG\./, /[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/),
  pastedKeyShape("SLACK_TOKEN", /xox[bp]-/, /\d{6,}-\d{6,}(?:-\d{6,})?-[A-Za-z0-9]{24,64}/, null),
];

// Broadcast also masks partial streamed keys and legacy prefixes that don't interrupt a paste.
export const broadcastSecretPattern = new RegExp(
  String.raw`\b(?:${PASTED_KEY_SHAPES.map(({ prefix }) => prefix.source).join("|")}|sk_|glpat-|xox[ars]-|AKIA)[\w-]{8,}(?:\.[\w-]+)*`,
);

// Build tools ship variables with these prefixes to the browser, so a NAME=value line using one
// holds a value its owner already publishes.
const PUBLIC_ENV_PREFIXES = [
  "NEXT_PUBLIC_",
  "NUXT_PUBLIC_",
  "EXPO_PUBLIC_",
  "PUBLIC_",
  "VITE_",
  "REACT_APP_",
  "VUE_APP_",
  "GATSBY_",
  "STORYBOOK_",
];

const PASTED_ASSIGNMENT =
  /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{0,63})[ \t]*=[ \t]*(["']?)([^\s"'#]+)\2(?:[ \t]*#.*)?$/;

export interface PastedSecret {
  /** The key alone, without a `NAME=` the paste carried. */
  readonly value: string;
  /** The paste's own name, or one guessed from the key's shape. */
  readonly name: string;
}

// Random bodies have both cases with two capitals in a row somewhere (and a digit, when the
// alphabet has digits); camelCase names and Title-Case slugs almost never do.
function looksRandom(body: string, alphabet: "alnum" | "letters") {
  return /[a-z]/.test(body) && /[A-Z]{2}/.test(body) && (alphabet === "letters" || /\d/.test(body));
}

function matchPastedKey(value: string) {
  for (const shape of PASTED_KEY_SHAPES) {
    const match = shape.pattern.exec(value);
    if (match === null) continue;
    const prefix = match[1] ?? "";
    const body = match[2] ?? value.slice(prefix.length);
    if (shape.body !== null && !looksRandom(body, shape.body)) return null;
    return shape.name;
  }
  return null;
}

/** The key when the whole paste is one known API key shape, optionally as a single `NAME=value`. */
export function detectPastedSecret(text: string): PastedSecret | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  const assignment = PASTED_ASSIGNMENT.exec(trimmed);
  const assigned = assignment?.[1]?.toUpperCase();
  if (assigned !== undefined && PUBLIC_ENV_PREFIXES.some((prefix) => assigned.startsWith(prefix))) {
    return null;
  }
  const value = assignment?.[3] ?? trimmed;
  const name = matchPastedKey(value);
  if (name === null) return null;
  return { value, name: assignment?.[1] ?? name };
}

/** Keep detected lines out of draft text, retaining each original for an explicit plain paste. */
export function detectPastedSecrets(text: string, formatted = text) {
  // Link restoration preserves line breaks. Detect on plain labels and retain formatting only on other lines.
  const lines = formatted === text ? null : formatted.split(/\r\n?|\n/);
  let index = 0;
  const secrets: Array<PastedSecret & { text: string }> = [];
  const remaining = text.replace(
    /([^\r\n]*)(\r\n?|\n|$)/g,
    (whole, line: string, ending: string) => {
      const restored = lines?.[index++];
      const secret = detectPastedSecret(line);
      if (!secret) return restored === undefined ? whole : restored + ending;
      secrets.push({ ...secret, text: line });
      return "";
    },
  );
  return secrets.length === 0 ? null : { secrets, text: remaining.trim() ? remaining : "" };
}

/** What the message carries in place of a stored key; the file path is all the agent needs. */
export const pastedSecretReference = (name: string, file: string) =>
  `${name} (saved in \`${file}\`; read it inside commands and never print it)`;

const PASTED_SECRET_REFERENCE_FILE =
  /\b([A-Za-z_][A-Za-z0-9_]{0,63}) \(saved in `([^`\r\n]+[\\/]secrets[\\/]files[\\/][0-9a-f]{32})`; read it inside commands and never print it\)/g;

export function pastedSecretReferenceFiles(text: string) {
  if (!text.includes("never print it)")) return [];
  return Array.from(text.matchAll(PASTED_SECRET_REFERENCE_FILE), (match) => ({
    name: match[1]!,
    file: match[2]!,
    start: match.index,
    end: match.index + match[0].length,
  }));
}
