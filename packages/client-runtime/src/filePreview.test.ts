import { describe, expect, it } from "vite-plus/test";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@cheche/shared/filePreview";
import { downloadWithRetry, readFilePreviewResponse } from "./filePreview.ts";

describe("readFilePreviewResponse", () => {
  it("supports native AbortSignal implementations without throwIfAborted", async () => {
    const signal = new AbortController().signal;
    Object.defineProperty(signal, "throwIfAborted", { value: undefined });
    await expect(readFilePreviewResponse(new Response("native text"), signal)).resolves.toEqual({
      text: "native text",
      truncated: false,
    });
  });

  it("stops consuming an unbounded response and cancels its stream", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(FILE_TEXT_PREVIEW_MAX_BYTES).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await readFilePreviewResponse(new Response(body), new AbortController().signal);
    expect(result.text.length).toBe(FILE_TEXT_PREVIEW_MAX_BYTES);
    expect(result.truncated).toBe(true);
    expect(cancelled).toBe(true);
  });

  it("rejects a file that ends before its known size", async () => {
    const signal = new AbortController().signal;
    await expect(readFilePreviewResponse(new Response("half"), signal, 8)).rejects.toThrow(
      "could not be loaded",
    );
  });
});

it("does not retry decoding binary data or a refused download without a fresh URL", async () => {
  for (const response of [new Response(new Uint8Array(64)), new Response(null, { status: 403 })]) {
    const signal = new AbortController().signal;
    let attempts = 0;
    await expect(
      downloadWithRetry(
        () => {
          attempts++;
          return readFilePreviewResponse(response, signal);
        },
        { signal },
      ),
    ).rejects.toThrow();
    expect(attempts).toBe(1);
  }
});
