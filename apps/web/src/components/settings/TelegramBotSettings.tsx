import { useRef, useState } from "react";
import { useGT } from "gt-react";
import {
  EnvironmentId,
  TELEGRAM_ATTACHMENT_LIMIT,
  ThreadId,
  type TelegramBotCommand,
  type TelegramBotResult,
} from "@cheche/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@cheche/client-runtime/state/runtime";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useVisibleThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { randomUUID } from "../../lib/utils";
import type { ComposerFileAttachment } from "../../composerDraftStore";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { Button } from "../ui/button";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow } from "./settingsLayout";

const inputClass = "rounded-md border border-input bg-background px-2 py-1 text-sm";

async function runWhileBusy<T>(
  setBusy: (busy: boolean) => void,
  work: () => Promise<T>,
  release?: () => void,
) {
  setBusy(true);
  try {
    return await work();
  } finally {
    setBusy(false);
    release?.();
  }
}

export function TelegramBotSettings() {
  const searchable = useSearchableSetting();
  const gt = useGT();
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const [open, setOpen] = useState(false);
  const hasEnvironment = (id: EnvironmentId | null): id is EnvironmentId =>
    id !== null && environments.some((env) => env.environmentId === id);
  const environmentId = hasEnvironment(selected)
    ? selected
    : hasEnvironment(primary)
      ? primary
      : (environments[0]?.environmentId ?? null);
  const call = useAtomCommand(serverEnvironment.telegramBots);
  const [resultState, setResultState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly value: TelegramBotResult;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorState, setErrorState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly message: string;
  } | null>(null);
  const result = resultState?.environmentId === environmentId ? resultState.value : null;
  const error = errorState?.environmentId === environmentId ? errorState.message : "";
  const manage = async (input: TelegramBotCommand, target = environmentId) => {
    if (!target) return false;
    setErrorState((current) => (current?.environmentId === target ? null : current));
    return runWhileBusy(setBusy, async () => {
      const answer = await call({ environmentId: target, input });
      if (answer._tag === "Success") {
        setResultState({ environmentId: target, value: answer.value });
        return true;
      } else if (!isAtomCommandInterrupted(answer)) {
        const cause = squashAtomCommandFailure(answer);
        setErrorState({
          environmentId: target,
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
      return false;
    });
  };
  return (
    <SettingsRow
      {...searchable("telegram-bots")}
      title={gt`Telegram bots`}
      description={gt`Pair a private Telegram conversation with a thread on one machine.`}
      control={
        <Button
          variant="outline"
          size="sm"
          aria-expanded={open}
          disabled={busy || !environmentId}
          onClick={() => {
            setOpen(!open);
            setResultState(null);
            if (!open && environmentId) {
              setSelected(environmentId);
              void manage({ action: "list" });
            }
          }}
        >
          {open ? gt`Close` : gt`Manage bots`}
        </Button>
      }
    >
      {open && (
        <div className="mt-2 grid max-w-xl gap-2">
          <label>
            {gt`Machine`}{" "}
            <select
              className={inputClass}
              value={environmentId ?? ""}
              disabled={busy}
              onChange={(e) => {
                const id = EnvironmentId.make(e.target.value);
                setSelected(id);
                setResultState(null);
                void manage({ action: "list" }, id);
              }}
            >
              {environments.map((env) => (
                <option key={env.environmentId} value={env.environmentId}>
                  {env.label}
                </option>
              ))}
            </select>
          </label>
          {environmentId && (
            <BotBindings
              key={environmentId}
              environmentId={environmentId}
              result={result}
              busy={busy}
              error={error}
              manage={manage}
            />
          )}
        </div>
      )}
    </SettingsRow>
  );
}

type Manage = (input: TelegramBotCommand) => Promise<boolean>;

function PairedFileSender({
  botId,
  username,
  bindingId,
  environmentId,
  busy,
  manage,
}: {
  botId: string;
  username: string;
  bindingId: string;
  environmentId: EnvironmentId;
  busy: boolean;
  manage: Manage;
}) {
  const gt = useGT();
  const picker = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");
  const send = async () => {
    if (!file || busy || sending) return;
    setNotice("");
    const attachment: ComposerFileAttachment = {
      id: randomUUID(),
      type: "file",
      file,
      name: file.name,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.size,
    };
    await runWhileBusy(
      setSending,
      async () => {
        startAttachmentUpload({ environmentId, image: attachment });
        await awaitAttachmentUploads([attachment.id]);
        const uploaded = getUploadedAttachments({ environmentId, images: [attachment] })?.[0];
        if (!uploaded || uploaded.type !== "file") {
          setNotice(gt`The upload failed. No file was sent to Telegram.`);
          return;
        }
        const sent = await manage({
          action: "sendFile",
          botId,
          bindingId,
          attachment: {
            type: "file",
            id: uploaded.id,
            name: uploaded.name,
            mimeType: uploaded.mimeType,
            sizeBytes: uploaded.sizeBytes,
          },
        });
        if (sent) {
          setNotice(gt`Sent to @${{ username }}.`);
          setFile(null);
        }
      },
      () => releaseAttachmentUpload(attachment.id),
    ).catch(() => {
      setNotice(gt`Could not confirm delivery. Check Telegram before retrying.`);
    });
  };
  return (
    <>
      <input
        type="file"
        hidden
        ref={picker}
        disabled={sending || busy}
        onChange={(event) => {
          const selected = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!selected) return;
          setNotice("");
          if (
            !selected.size ||
            selected.size > TELEGRAM_ATTACHMENT_LIMIT ||
            selected.name.length > 255
          ) {
            setNotice(
              gt`Choose a nonempty file up to 20 MB with a name of at most 255 characters.`,
            );
            setFile(null);
            return;
          }
          setFile(selected);
        }}
      />
      {file ? (
        <>
          <span className="max-w-52 break-all">{file.name}</span>
          <Button size="sm" disabled={sending || busy} onClick={() => void send()}>
            {sending ? gt`Sending…` : gt`Send file to @${{ username }}`}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={sending || busy}
            onClick={() => setFile(null)}
          >{gt`Cancel`}</Button>
        </>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => picker.current?.click()}
        >{gt`Choose file`}</Button>
      )}
      {notice ? (
        <p className="basis-full text-xs text-muted-foreground" role="status">
          {notice}
        </p>
      ) : null}
    </>
  );
}

function BotBindings({
  environmentId,
  result,
  busy,
  error,
  manage,
}: {
  environmentId: EnvironmentId;
  result: TelegramBotResult | null;
  busy: boolean;
  error: string;
  manage: Manage;
}) {
  const gt = useGT();
  const threads = useVisibleThreadShells().filter(
    (t) => t.environmentId === environmentId && t.archivedAt === null,
  );
  const [thread, setThread] = useState("");
  const [credential, setCredential] = useState("CHECODE_TELEGRAM_BOT_TOKEN");
  const [pin, setPin] = useState(false);
  return (
    <div className="grid gap-2 text-sm">
      <label>
        {gt`Bot token environment variable on the server`}
        <input
          className={inputClass + " block w-full"}
          value={credential}
          spellCheck={false}
          onChange={(e) => setCredential(e.target.value)}
        />
      </label>
      <label>
        {gt`Thread`}{" "}
        <select
          className={inputClass + " max-w-full"}
          value={thread}
          onChange={(e) => setThread(e.target.value)}
        >
          <option value="">{gt`Select a thread`}</option>
          {threads.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title || t.id}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={pin} onChange={(e) => setPin(e.target.checked)} />
        {gt`Keep this thread's current model and reasoning settings for the bot`}
      </label>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={
            busy || !thread || !/^CHECODE_TELEGRAM_BOT_TOKEN(?:_[A-Z0-9_]{1,48})?$/.test(credential)
          }
          onClick={() =>
            void manage({
              action: "pair",
              credential,
              threadId: ThreadId.make(thread),
              pinModel: pin,
            })
          }
        >{gt`Create pairing link`}</Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void manage({ action: "list" })}
        >{gt`Refresh bots`}</Button>
      </div>
      {result?.pairingLink && (
        <a
          className="text-primary underline"
          href={result.pairingLink}
          target="_blank"
          rel="noreferrer noopener"
        >{gt`Open the private pairing link in Telegram within ten minutes`}</a>
      )}
      {result?.bots.map((bot) => (
        <div key={bot.botId} className="flex flex-wrap items-center gap-2">
          <span>
            @{bot.username} · {threads.find((t) => t.id === bot.threadId)?.title || bot.threadId} ·{" "}
            {bot.model ?? gt`Thread model`} · {bot.paired ? gt`Paired` : gt`Awaiting pairing`}
          </span>
          {!bot.configured && <span>{gt`Credential unavailable`}</span>}
          {bot.paired && bot.configured && bot.bindingId ? (
            <PairedFileSender
              key={bot.bindingId}
              botId={bot.botId}
              username={bot.username}
              bindingId={bot.bindingId}
              environmentId={environmentId}
              busy={busy}
              manage={manage}
            />
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void manage({ action: "disconnect", botId: bot.botId })}
          >{gt`Disconnect`}</Button>
        </div>
      ))}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
