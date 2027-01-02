import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { ComposerImageAttachment } from "../../composerDraftStore";
import { serializeComposerImages } from "./composerImagePersistence";

function image(id: string): ComposerImageAttachment {
  const file = new File([id], `${id}.png`, { type: "image/png" });
  return {
    type: "image",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: `blob:${id}`,
    file,
  };
}

describe("serializeComposerImages", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads only new images and drops removed images without rereading retained bytes", async () => {
    const a = image("a");
    const b = image("b");
    const readFiles: Blob[] = [];
    class FakeFileReader {
      result: string | null = null;
      error: Error | null = null;
      private readonly listeners = new Map<string, Array<() => void>>();

      addEventListener(type: string, listener: () => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }

      readAsDataURL(file: Blob) {
        readFiles.push(file);
        queueMicrotask(() => {
          this.result =
            file === a.file ? "data:image/png;base64,YQ==" : "data:image/png;base64,Yg==";
          for (const listener of this.listeners.get("load") ?? []) listener();
        });
      }
    }
    vi.stubGlobal("FileReader", FakeFileReader);

    const first = await serializeComposerImages([a], []);
    expect(first).toEqual([
      {
        id: "a",
        name: "a.png",
        mimeType: "image/png",
        sizeBytes: 1,
        dataUrl: "data:image/png;base64,YQ==",
      },
    ]);
    expect(readFiles).toEqual([a.file]);

    const second = await serializeComposerImages([a, b], first);
    expect(second).toEqual([
      first[0],
      {
        id: "b",
        name: "b.png",
        mimeType: "image/png",
        sizeBytes: 1,
        dataUrl: "data:image/png;base64,Yg==",
      },
    ]);
    expect(readFiles).toEqual([a.file, b.file]);

    expect(await serializeComposerImages([a], second)).toEqual(first);
    expect(await serializeComposerImages([], second)).toEqual([]);
    expect(readFiles).toEqual([a.file, b.file]);
  });
});
