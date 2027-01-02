interface NativeTextCompression {
  compressText(text: string): Promise<Uint8Array>;
  decompressText(data: Uint8Array): Promise<string | null>;
}

// Imported lazily: loading `expo` at module scope breaks Node tests that import the cache.
let nativeTextCompressionPromise: Promise<NativeTextCompression> | null = null;

const nativeTextCompression = (): Promise<NativeTextCompression> => {
  if (nativeTextCompressionPromise === null) {
    nativeTextCompressionPromise = import("expo")
      .then((expo) => expo.requireNativeModule<NativeTextCompression>("CheNativeControls"))
      .catch((error) => {
        nativeTextCompressionPromise = null;
        throw error;
      });
  }
  return nativeTextCompressionPromise;
};

export const compressText = async (text: string) =>
  (await nativeTextCompression()).compressText(text);
/** Null when the data is damaged. */
export const decompressText = async (data: Uint8Array) => {
  const native = await nativeTextCompression();
  return native.decompressText(data).catch(() => null);
};
