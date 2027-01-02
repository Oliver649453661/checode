import { expect, it } from "vite-plus/test";
import { decodeImagePreview } from "./decodeImagePreview";
import workerUrl from "./imageDecode.worker.ts?worker&url";
import photoUrl from "../../../test/fixtures/images/photo.heic?url";

it("decodes HEIC under the desktop content security policy", async () => {
  const bytes = await (await fetch(photoUrl)).arrayBuffer();
  const frame = document.createElement("iframe");
  frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'self' blob:"><script>
    onmessage = async ({ data }) => {
      const url = URL.createObjectURL(new Blob(['import ' + JSON.stringify(data.workerUrl)], { type: 'text/javascript' }));
      const worker = new Worker(url, { type: 'module' });
      worker.onmessage = ({ data }) => {
        parent.postMessage(data, '*');
        worker.terminate();
        URL.revokeObjectURL(url);
      };
      worker.onerror = (event) => parent.postMessage({ error: event.message }, '*');
      worker.postMessage({ bytes: data.bytes, heif: true }, [data.bytes]);
    };
  </script>`;
  const controller = new AbortController();
  try {
    const loaded = new Promise<void>((resolve) =>
      frame.addEventListener("load", () => resolve(), { once: true }),
    );
    document.body.append(frame);
    await loaded;
    const decoded = new Promise<{ blob?: Blob; error?: string }>((resolve) => {
      window.addEventListener(
        "message",
        (event) => {
          if (event.source === frame.contentWindow) resolve(event.data);
        },
        { signal: controller.signal },
      );
    });
    frame.contentWindow!.postMessage(
      { bytes, workerUrl: new URL(workerUrl, location.href).href },
      "*",
      [bytes],
    );
    const result = await decoded;
    expect(result.error).toBeUndefined();
    expect(result.blob?.type).toBe("image/png");
    const bitmap = await createImageBitmap(result.blob!);
    expect([bitmap.width, bitmap.height]).toEqual([128, 128]);
    bitmap.close();
  } finally {
    controller.abort();
    frame.remove();
  }
});

function samplesTiff(width: number, photometric: number, components: number, samples: number[]) {
  const tags = [
    [256, 3, 1, width],
    [257, 3, 1, 1],
    [258, 3, 1, 8],
    [259, 3, 1, 1],
    [262, 3, 1, photometric],
    [273, 4, 1, 0],
    [277, 3, 1, components],
    [278, 3, 1, 1],
    [279, 4, 1, samples.length],
  ];
  const data = 14 + tags.length * 12;
  tags[5]![3] = data;
  const bytes = new ArrayBuffer(data + samples.length);
  const view = new DataView(bytes);
  view.setUint16(0, 0x4949);
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, tags.length, true);
  tags.forEach(([tag, type, count, value], index) => {
    const entry = 10 + index * 12;
    view.setUint16(entry, tag!, true);
    view.setUint16(entry + 2, type!, true);
    view.setUint32(entry + 4, count!, true);
    if (type === 3) view.setUint16(entry + 8, value!, true);
    else view.setUint32(entry + 8, value!, true);
  });
  new Uint8Array(bytes, data).set(samples);
  return bytes;
}

it("keeps exact pixels when decoding opaque 8-bit RGB and grayscale TIFFs", async () => {
  const cases = [
    {
      name: "RGB",
      tiff: samplesTiff(3, 2, 3, [10, 20, 30, 200, 100, 50, 0, 128, 255]),
      expected: [10, 20, 30, 255, 200, 100, 50, 255, 0, 128, 255, 255],
    },
    {
      name: "BlackIsZero",
      tiff: samplesTiff(3, 1, 1, [0, 127, 255]),
      expected: [0, 0, 0, 255, 127, 127, 127, 255, 255, 255, 255, 255],
    },
    {
      name: "WhiteIsZero",
      tiff: samplesTiff(3, 0, 1, [0, 127, 255]),
      expected: [255, 255, 255, 255, 128, 128, 128, 255, 0, 0, 0, 255],
    },
  ];
  for (const testCase of cases) {
    const src = URL.createObjectURL(new Blob([testCase.tiff]));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const bitmap = await createImageBitmap(
      await decodeImagePreview(src, false, new AbortController().signal),
    );
    const context = new OffscreenCanvas(3, 1).getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const pixels = Array.from(context.getImageData(0, 0, 3, 1).data);
    expect(pixels, testCase.name).toEqual(testCase.expected);
  }
});
