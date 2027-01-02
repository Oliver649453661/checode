import {
  downloadError,
  downloadWithRetry,
  filePreviewResponseSize,
  readFilePreviewSize,
} from "@cheche/client-runtime/file-preview";
import { formatAttachmentSize } from "@cheche/client-runtime/state/attachments";
import {
  ARCHIVE_ENTRY_MAX_BYTES,
  ARCHIVE_MAX_BYTES,
  boundedZip,
} from "@cheche/client-runtime/zip/bounded-zip";
import { isZipError } from "@cheche/client-runtime/zip/error";
import { zipErrorText } from "@cheche/client-runtime/zip/error-messages";
import {
  buildZipTree,
  flattenZipTree,
  zipFolderLabel,
  type ZipEntry,
  type ZipTreeNode,
  type ZipTreeRow,
} from "@cheche/client-runtime/zip/tree";
import { filePreviewDelimiter, parseDelimitedPreview } from "@cheche/shared/delimitedPreview";
import {
  decodeFilePreviewText,
  filePreviewKind,
  hostPreviewMimeTypeFromExtension,
} from "@cheche/shared/filePreview";
import * as Base64 from "effect/encoding/Base64";
import { msg, part, plural } from "gt-i18n";
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  View,
} from "nitro-ui-renderer";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { useUnloadedAssetUrl } from "../../state/assets.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { ImageGalleryView } from "../../ui/ImageGalleryView.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { shareFile, shareUrl } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { DelimitedFilePreview } from "./DelimitedFilePreview.tsx";
import { FilePasswordPrompt } from "./FilePasswordPrompt.tsx";
import { SourceView } from "./SourceView.tsx";
import { SvgFilePreview } from "./SvgFilePreview.tsx";
import { zipDownloadTimeLeft } from "./zipFile.ts";

interface ZipArchive {
  readonly entries: ReadonlyArray<ZipEntry>;
  readonly fileCount: number;
}

type ArchiveState =
  | {
      readonly status: "loading";
      readonly receivedBytes: number;
      readonly totalBytes: number;
      readonly timeLeft: string | null;
    }
  | { readonly status: "locked"; readonly bytes: ArrayBuffer; readonly incorrect: boolean }
  | { readonly status: "ready"; readonly archive: ZipArchive }
  | {
      readonly status: "failed";
      readonly title: string;
      readonly detail: string;
      readonly retry: boolean;
      readonly canLoadAnyway?: boolean;
      readonly sizeBytes?: number | undefined;
    };

async function openArchive(
  bytes: ArrayBuffer,
  signal: AbortSignal,
  password?: string,
): Promise<ArchiveState> {
  try {
    const files = await boundedZip(bytes, ARCHIVE_MAX_BYTES, {
      password,
      signal,
      maxFileBytes: Infinity,
      totalLimit: Math.max(ARCHIVE_MAX_BYTES, bytes.byteLength),
    });
    const entries = [...files].map(([path, file]): ZipEntry => {
      const name = path.split("/").findLast(Boolean) ?? path;
      const dot = name.lastIndexOf(".");
      return {
        path,
        name,
        isDirectory: file.directory,
        sizeBytes: file.bytes.byteLength,
        mimeType:
          (dot > 0 ? hostPreviewMimeTypeFromExtension(name.slice(dot).toLowerCase()) : null) ??
          "application/octet-stream",
        bytes: file.bytes,
      };
    });
    return {
      status: "ready",
      archive: {
        entries,
        fileCount: entries.filter((entry) => !entry.isDirectory).length,
      },
    };
  } catch (cause) {
    if (
      isZipError(cause) &&
      (cause.code === "password-required" || cause.code === "password-incorrect")
    ) {
      return { status: "locked", bytes, incorrect: cause.code === "password-incorrect" };
    }
    return {
      status: "failed",
      title: mNow(msg("Couldn't browse this ZIP")),
      detail:
        cause instanceof Error
          ? mNow(
              msg`${{ error: isZipError(cause) ? zipErrorText(cause.code, mNow) : cause.message }} Save the ZIP to open it in another app.`,
            )
          : mNow(msg("It may be incomplete or damaged. Save the ZIP to open it in another app.")),
      retry: false,
    };
  }
}

const PROGRESS_THROTTLE_MS = 100;
const PROGRESS_MIN_DELTA_BYTES = 64 * 1024;

async function readZipBody(
  body: ReadableStream<Uint8Array>,
  limit: number,
  onProgress: (receivedBytes: number) => void,
): Promise<ArrayBuffer | "too-large"> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let lastReportedAt = 0;
  let lastReportedBytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > limit) return "too-large";
      chunks.push(value);
      const now = Date.now();
      if (
        lastReportedAt === 0 ||
        now - lastReportedAt >= PROGRESS_THROTTLE_MS ||
        received - lastReportedBytes >= PROGRESS_MIN_DELTA_BYTES
      ) {
        lastReportedAt = now;
        lastReportedBytes = received;
        onProgress(received);
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  if (received !== lastReportedBytes) onProgress(received);
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

/** apps/mobile's ZipArchiveView: downloads, unlocks, searches, and previews entries inside a ZIP archive. */
export function ZipArchiveView(props: {
  readonly name: string;
  readonly url: string | null;
  readonly sizeBytes?: number;
  readonly refresh?: () => Promise<string | null>;
}) {
  const [revision, setRevision] = useState(0);
  const [loadAnyway, setLoadAnyway] = useState(false);
  const file = useUnloadedAssetUrl(props.url);
  return (
    <ZipArchiveSession
      key={`${file.url ?? ""}:${revision}:${loadAnyway}`}
      name={props.name}
      url={file.url}
      onLoad={() => file.setLoaded(true)}
      {...(props.sizeBytes === undefined ? {} : { sizeBytes: props.sizeBytes })}
      {...(props.refresh === undefined ? {} : { refresh: props.refresh })}
      limit={loadAnyway ? Infinity : ARCHIVE_MAX_BYTES}
      onLoadAnyway={() => setLoadAnyway(true)}
      onRetry={() => setRevision((value) => value + 1)}
    />
  );
}

function ZipArchiveSession(props: {
  readonly name: string;
  readonly url: string | null;
  readonly sizeBytes?: number;
  readonly refresh?: () => Promise<string | null>;
  readonly limit: number;
  readonly onLoad: () => void;
  readonly onLoadAnyway: () => void;
  readonly onRetry: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const sizeBytes = props.sizeBytes ?? 0;
  const [state, setState] = useState<ArchiveState>({
    status: "loading",
    receivedBytes: 0,
    totalBytes: sizeBytes,
    timeLeft: null,
  });
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedEntry, setSelectedEntry] = useState<ZipEntry | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const handleLoad = useEffectEvent(props.onLoad);
  const refreshUrl = useEffectEvent(() => props.refresh?.() ?? Promise.resolve(null));
  const archiveEntries = state.status === "ready" ? state.archive.entries : null;
  const tree = useMemo(
    () => (archiveEntries === null ? null : buildZipTree(archiveEntries)),
    [archiveEntries],
  );

  useEffect(() => {
    const url = props.url;
    if (!url) return;
    const abort = new AbortController();
    controllerRef.current = abort;
    let downloadUrl = url;
    const load = async (newUrl: string | null, isRetry: boolean) => {
      const startedAt = Date.now();
      const tooLarge = (sizeBytes?: number) => ({
        status: "failed" as const,
        title: mNow(msg("This file is too large to preview.")),
        detail: "",
        retry: false,
        canLoadAnyway: props.limit !== Infinity,
        sizeBytes,
      });
      if (sizeBytes > props.limit) return tooLarge(sizeBytes);
      downloadUrl = (isRetry ? newUrl : null) ?? downloadUrl;
      const response = await fetch(downloadUrl, {
        signal: abort.signal,
        ...(isRetry ? { headers: { "Cache-Control": "no-cache" } } : {}),
      });
      const headerSize = filePreviewResponseSize(response);
      const knownSize = headerSize ?? (sizeBytes > 0 ? sizeBytes : undefined);
      if (response.status === 413 || (headerSize ?? 0) > props.limit) {
        void response.body?.cancel().catch(() => undefined);
        return tooLarge(knownSize);
      }
      if (!response.ok)
        throw downloadError(
          response,
          new Error(`The ZIP download failed with ${response.status}.`),
        );
      let buffer: ArrayBuffer;
      if (response.body && typeof response.body.getReader === "function") {
        const totalBytes = knownSize ?? 0;
        const body = await readZipBody(response.body, props.limit, (received) =>
          setState({
            status: "loading",
            receivedBytes: received,
            totalBytes,
            timeLeft: zipDownloadTimeLeft(
              {
                receivedBytes: received,
                totalBytes,
                elapsedMs: Date.now() - startedAt,
              },
              mNow,
            ),
          }),
        );
        if (body === "too-large") return tooLarge();
        buffer = body;
      } else {
        buffer = await response.arrayBuffer();
        if (buffer.byteLength > props.limit) return tooLarge(buffer.byteLength);
      }
      abort.signal.throwIfAborted();
      if (buffer.byteLength < (knownSize ?? 0)) throw new Error("The ZIP download was cut.");
      return openArchive(buffer, abort.signal);
    };
    void downloadWithRetry(load, { signal: abort.signal, refresh: refreshUrl })
      .then((next) => {
        if (abort.signal.aborted) return;
        setState(next);
        if (next.status !== "failed") handleLoad();
        if (next.status === "failed" && next.canLoadAnyway && next.sizeBytes === undefined) {
          void readFilePreviewSize(downloadUrl, abort.signal).then((size) => {
            if (!abort.signal.aborted && size !== undefined) setState({ ...next, sizeBytes: size });
          });
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) {
          setState({
            status: "failed",
            title: mNow(msg("Couldn't download this ZIP")),
            detail: mNow(msg("Check the connection to this environment and try again.")),
            retry: true,
          });
        }
      });
    return () => abort.abort();
  }, [props.url, sizeBytes, props.limit]);

  if (selectedEntry !== null) {
    return (
      <ZipEntryPreview
        archiveName={props.name}
        entry={selectedEntry}
        onBack={() => setSelectedEntry(null)}
      />
    );
  }

  if (state.status === "loading") {
    const totalBytes = state.totalBytes;
    const fraction = totalBytes > 0 ? Math.min(1, state.receivedBytes / totalBytes) : 0;
    return (
      <View
        layout={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          gap: 14,
          paddingLeft: 32,
          paddingRight: 32,
        }}
      >
        <ActivityIndicator />
        <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
          {state.receivedBytes > 0
            ? totalBytes > 0
              ? `${formatAttachmentSize(state.receivedBytes, m, locale)} / ${formatAttachmentSize(totalBytes, m, locale)}`
              : formatAttachmentSize(state.receivedBytes, m, locale)
            : m(msg("Opening ZIP..."))}
        </Text>
        {totalBytes > 0 && state.receivedBytes > 0 ? (
          <View
            layout={{
              width: "100%",
              maxWidth: 260,
              height: 4,
              flexDirection: "row",
              overflow: "hidden",
            }}
            style={{ background: theme.subtle, cornerRadius: 2 }}
          >
            <View
              layout={{ flex: fraction }}
              style={{ background: theme.primary, cornerRadius: 2 }}
            />
            <View layout={{ flex: 1 - fraction }} />
          </View>
        ) : null}
        {state.timeLeft ? (
          <Text fontSize={12} color={theme.muted} textAlign="center">
            {state.timeLeft}
          </Text>
        ) : null}
        {state.receivedBytes > 0 ? (
          <Button
            label={m(msg("Cancel"))}
            tone="secondary"
            compact
            onPress={() => {
              controllerRef.current?.abort();
              setState({
                status: "failed",
                title: m(msg("Download cancelled")),
                detail: m(msg("The ZIP wasn't downloaded. Try again to list its files.")),
                retry: true,
              });
            }}
          />
        ) : null}
      </View>
    );
  }

  if (state.status === "locked") {
    return (
      <FilePasswordPrompt
        incorrect={state.incorrect}
        onSubmit={(password) => {
          const signal = controllerRef.current?.signal ?? new AbortController().signal;
          const bytes = state.bytes;
          setState({ status: "loading", receivedBytes: 0, totalBytes: sizeBytes, timeLeft: null });
          void openArchive(bytes, signal, password).then((next) => {
            if (!signal.aborted) setState(next);
          });
        }}
      />
    );
  }

  if (state.status === "failed") {
    return (
      <View layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 16 }}>
        <ListMessage
          icon="archivebox"
          title={state.title}
          detail={
            state.sizeBytes === undefined
              ? state.detail
              : formatAttachmentSize(state.sizeBytes, m, locale)
          }
        />
        <View layout={{ flexDirection: "row", gap: 12 }}>
          {state.canLoadAnyway ? (
            <Button label={m(msg("Load anyway"))} tone="primary" onPress={props.onLoadAnyway} />
          ) : state.retry ? (
            <Button label={m(msg("Try again"))} tone="primary" onPress={props.onRetry} />
          ) : null}
          {props.url ? (
            <Button
              label={m(msg("Save ZIP"))}
              tone={state.retry || state.canLoadAnyway ? "secondary" : "primary"}
              onPress={() => shareUrl(props.url!)}
            />
          ) : null}
        </View>
      </View>
    );
  }

  const { archive } = state;
  const toggleFolder = (path: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  return (
    <ZipArchiveList
      archive={archive}
      tree={tree!}
      query={query}
      collapsed={collapsed}
      onQueryChange={setQuery}
      onToggleFolder={toggleFolder}
      onSelectEntry={setSelectedEntry}
    />
  );
}

type ZipListRows = {
  entry: {
    readonly row: ZipTreeRow;
    readonly collapsed: boolean;
    readonly detail: string;
  };
  empty: {
    readonly title: string;
    readonly detail: string;
  };
};

interface ZipListHandlers {
  readonly onToggleFolder: (path: string) => void;
  readonly onSelectEntry: (entry: ZipEntry) => void;
}

const ZipListHandlersContext = createContext<React.RefObject<ZipListHandlers> | null>(null);

function ZipEntryRowView(props: ZipListRows["entry"]) {
  const theme = useTheme();
  const handlers = useContext(ZipListHandlersContext);
  const { row, collapsed, detail } = props;
  const { node, depth } = row;
  const entry = node.entry;
  const folder = entry ? null : zipFolderLabel(node.label);
  return (
    <Pressable
      onPress={() =>
        entry ? handlers?.current.onSelectEntry(entry) : handlers?.current.onToggleFolder(node.path)
      }
      layout={{
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 12 + depth * 18,
        paddingRight: 16,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <View layout={{ width: 14, alignItems: "center" }}>
        {entry ? null : (
          <Icon
            name={collapsed ? "chevron.right" : "chevron.down"}
            size={11}
            color={theme.iconMuted}
          />
        )}
      </View>
      <Icon name={entry ? fileIconName(node.path) : "folder"} size={16} color={theme.iconMuted} />
      <Text
        fontSize={14}
        color={theme.foreground}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flex: 1 }}
      >
        {folder ? `${folder.prefix}${folder.name}` : node.label}
      </Text>
      <Text fontSize={12} color={theme.muted}>
        {detail}
      </Text>
    </Pressable>
  );
}

const zipListRenderers: ListRenderers<ZipListRows> = {
  entry: ({ item }) => <ZipEntryRowView {...item.data} />,
  empty: ({ item }) => <ListMessage icon="archivebox" {...item.data} />,
};

function ZipArchiveList(props: {
  readonly archive: ZipArchive;
  readonly tree: ReadonlyArray<ZipTreeNode>;
  readonly query: string;
  readonly collapsed: ReadonlySet<string>;
  readonly onQueryChange: (query: string) => void;
  readonly onToggleFolder: (path: string) => void;
  readonly onSelectEntry: (entry: ZipEntry) => void;
}) {
  const { archive, tree, query, collapsed } = props;
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const insets = useSafeArea("left", "right");
  const rows = useMemo(() => flattenZipTree(tree, collapsed, query), [tree, collapsed, query]);
  const handlersRef = useRef<ZipListHandlers>({
    onToggleFolder: props.onToggleFolder,
    onSelectEntry: props.onSelectEntry,
  });
  useLayoutEffect(() => {
    handlersRef.current = {
      onToggleFolder: props.onToggleFolder,
      onSelectEntry: props.onSelectEntry,
    };
  });

  const [dataSource] = useState(() =>
    createListDataSource<ZipListRows>({
      isContentEqualByType: {
        entry: (left, right) =>
          left.data.row.node === right.data.row.node &&
          left.data.row.depth === right.data.row.depth &&
          left.data.collapsed === right.data.collapsed &&
          left.data.detail === right.data.detail,
        empty: (left, right) =>
          left.data.title === right.data.title && left.data.detail === right.data.detail,
      },
    }),
  );

  const listItems = useMemo<Array<ListItem<ZipListRows>>>(() => {
    if (rows.length === 0) {
      return [
        {
          type: "empty",
          key: "empty",
          data: {
            title: query.trim()
              ? m(msg`No files match “${{ query: query.trim() }}”`)
              : m(msg("This ZIP is empty")),
            detail: query.trim()
              ? m(msg("The filter checks file names and folder paths."))
              : m(msg("It has no files.")),
          },
        },
      ];
    }
    return rows.map((row) => {
      const { node } = row;
      const entry = node.entry;
      const isCollapsed = collapsed.has(node.path);
      const detail = entry
        ? formatAttachmentSize(entry.sizeBytes, m, locale)
        : isCollapsed
          ? m(
              msg`${plural(
                { count: node.fileCount },
                {
                  one: part`${{ count: node.fileCount }} file`,
                  other: part`${{ count: node.fileCount }} files`,
                },
              )}`,
            )
          : "";
      return {
        type: "entry",
        key: `${entry ? "f" : "d"}:${node.path}`,
        data: { row, collapsed: isCollapsed, detail },
      };
    });
  }, [collapsed, locale, m, query, rows]);

  useEffect(() => {
    dataSource.replaceData(listItems);
  }, [dataSource, listItems]);

  return (
    <ZipListHandlersContext.Provider value={handlersRef}>
      <View layout={{ flex: 1 }}>
        <View
          layout={{
            paddingLeft: 16 + insets.left,
            paddingRight: 16 + insets.right,
            paddingTop: 12,
            paddingBottom: 8,
          }}
        >
          <View
            layout={{
              height: 38,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingLeft: 12,
              paddingRight: 12,
            }}
            style={{ background: theme.subtle, cornerRadius: 10 }}
          >
            <Icon name="magnifyingglass" size={14} color={theme.iconMuted} />
            <TextInput
              defaultValue={query}
              placeholder={m(
                msg`${plural(
                  { count: archive.fileCount },
                  {
                    one: part`Filter ${{ count: archive.fileCount }} file`,
                    other: part`Filter ${{ count: archive.fileCount }} files`,
                  },
                )}`,
              )}
              onTextChanged={(change) => props.onQueryChange(change.text)}
              layout={{ flex: 1, height: 36 }}
            />
          </View>
        </View>
        <List
          dataSource={dataSource}
          renderers={zipListRenderers}
          estimatedItemSize={44}
          contentPadding={{ left: insets.left, right: insets.right, top: 0, bottom: 28 }}
          layout={{ flex: 1 }}
        />
      </View>
    </ZipListHandlersContext.Provider>
  );
}

function ZipEntryPreview(props: {
  readonly archiveName: string;
  readonly entry: ZipEntry;
  readonly onBack: () => void;
}) {
  const { entry } = props;
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [rendered, setRendered] = useState(true);
  const kind = filePreviewKind({ name: entry.name, mimeType: entry.mimeType });
  const isSvg = /\.svg$/i.test(entry.name) || entry.mimeType === "image/svg+xml";
  const isText = kind === "text" || kind === "markdown" || kind === "html" || isSvg;
  const tooBig = entry.sizeBytes > ARCHIVE_ENTRY_MAX_BYTES;
  const decoded = !tooBig && isText ? decodeFilePreviewText(entry.bytes) : null;
  const delimiter = filePreviewDelimiter({ name: entry.name, mimeType: entry.mimeType });
  const table =
    decoded && delimiter
      ? parseDelimitedPreview(decoded.text, delimiter, { inputComplete: !decoded.truncated })
      : null;
  const hasRenderedMode = kind === "markdown" || table !== null || isSvg;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 10,
          paddingBottom: 10,
        }}
        style={{ background: theme.groupedCard }}
      >
        <Button label={m(msg("Back"))} tone="text" compact onPress={props.onBack} />
        <View layout={{ flex: 1 }}>
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
          >
            {entry.name}
          </Text>
          <Text fontSize={11} color={theme.muted} numberOfLines={1} iosRenderer="label">
            {`${props.archiveName} · ${formatAttachmentSize(entry.sizeBytes, m, locale)}`}
          </Text>
        </View>
        {hasRenderedMode ? (
          <Button
            label={
              rendered
                ? m(msg({ context: "file view mode, raw source text" })`Source`)
                : m(msg({ context: "file view mode" })`Preview`)
            }
            tone="secondary"
            compact
            onPress={() => setRendered((current) => !current)}
          />
        ) : null}
        <Button
          label={m(msg("Share"))}
          tone="secondary"
          compact
          onPress={() => void shareFile(entry.bytes, entry.name)}
        />
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.border }} />

      {tooBig ? (
        <ListMessage
          icon="doc"
          title={m(msg("Too large to browse here"))}
          detail={m(
            msg`Previews stop at ${{ size: formatAttachmentSize(ARCHIVE_ENTRY_MAX_BYTES, m, locale) }}. Save the file to open it in another app.`,
          )}
        />
      ) : kind === "image" && !isSvg ? (
        <ZipImagePreview bytes={entry.bytes} mimeType={entry.mimeType} />
      ) : decoded !== null ? (
        isSvg && rendered ? (
          <SvgFilePreview svg={decoded.text} />
        ) : table !== null && rendered ? (
          <DelimitedFilePreview table={table} />
        ) : kind === "markdown" && rendered ? (
          <ScrollView layout={{ flex: 1 }}>
            <ScrollViewContent layout={{ padding: 16 }}>
              <Markdown text={decoded.text} />
            </ScrollViewContent>
          </ScrollView>
        ) : (
          <SourceView
            path={entry.name}
            contents={decoded.text}
            wordWrap={false}
            {...(decoded.truncated
              ? { notice: m(msg("Preview limited to the first 1 MB of this file.")) }
              : {})}
          />
        )
      ) : (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12 }}>
          <ListMessage
            icon="doc"
            title={m(msg("Preview not available here"))}
            detail={m(msg("Open it in Safari or share it to another app."))}
          />
          <View layout={{ flexDirection: "row", gap: 10 }}>
            <Button
              label={m(msg("Share"))}
              tone="primary"
              onPress={() => void shareFile(entry.bytes, entry.name)}
            />
            <Button
              label={m(msg("Copy path"))}
              tone="secondary"
              onPress={() => copyText(entry.path)}
            />
          </View>
        </View>
      )}
    </View>
  );
}

function ZipImagePreview(props: { readonly bytes: Uint8Array; readonly mimeType: string }) {
  const urls = useMemo(
    () => [`data:${props.mimeType};base64,${Base64.encode(props.bytes)}`],
    [props.bytes, props.mimeType],
  );
  return <ImageGalleryView urls={urls} layout={{ flex: 1 }} />;
}
