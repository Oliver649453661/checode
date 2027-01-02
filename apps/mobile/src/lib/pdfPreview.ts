import { downloadAttachmentForPreview, FileResponseMismatchError } from "./attachmentDownload";
import { msg } from "gt-react-native";
import { m } from "../i18n/messages";

export function isPdfPreviewUri(uri: string): boolean {
  try {
    return /\.pdf$/i.test(new URL(uri).pathname);
  } catch {
    return false;
  }
}

export function pdfInitialPage(uri: string): number {
  const page = Number(new URLSearchParams(uri.split("#", 2)[1]).get("page"));
  return Number.isSafeInteger(page) && page > 0 ? page : 1;
}

export function pdfLinkUrl(href: string, sourceUri: string): string | null {
  if (href.trim().length === 0) return null;
  try {
    const url = new URL(href, sourceUri);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export async function preparePdfPreview(uri: string, signal: AbortSignal) {
  if (signal.aborted) return null;
  const source = uri.split("#", 1)[0]!;
  let cached: { readonly uri: string; readonly dispose: () => void } | null;
  if (source.startsWith("file:")) {
    cached = { uri: source, dispose: () => {} };
  } else if (source.startsWith("content:")) {
    // Non-seekable Android content providers can fail random-access reads in react-native-pdf-jsi; copy to cache first.
    const { File, Paths } = await import("expo-file-system");
    const destination = new File(
      Paths.cache,
      `pdf-preview-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`,
    );
    new File(source).copy(destination);
    cached = {
      uri: destination.uri,
      dispose: () => {
        try {
          destination.delete();
        } catch {}
      },
    };
  } else {
    cached = await downloadAttachmentForPreview({
      url: source,
      attachment: { name: "preview.pdf", mimeType: "application/pdf" },
      signal,
    });
  }
  if (cached === null) return null;
  try {
    const { File, FileMode } = await import("expo-file-system");
    const handle = new File(cached.uri).open(FileMode.ReadOnly);
    try {
      const header = await handle.readBytes(5);
      if (String.fromCharCode(...header) !== "%PDF-") {
        throw new FileResponseMismatchError({
          message: m(msg("The server did not return a PDF. Check the connection and try again.")),
        });
      }
    } finally {
      handle.close();
    }
    if (signal.aborted) {
      cached.dispose();
      return null;
    }
    return cached;
  } catch (error) {
    cached.dispose();
    if (signal.aborted) return null;
    throw error;
  }
}
