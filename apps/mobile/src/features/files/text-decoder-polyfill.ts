// Hermes's TextDecoder rejects legacy labels such as GB18030, so GBK source files could not be previewed.
// Native decoders stay in use; only labels Hermes rejects lazily load the WHATWG-complete decoder.
type SpecTextDecoderConstructor = new (
  ...args: ConstructorParameters<typeof TextDecoder>
) => TextDecoder;

let cachedSpecTextDecoder: SpecTextDecoderConstructor | null = null;

function loadSpecTextDecoder(): SpecTextDecoderConstructor {
  if (cachedSpecTextDecoder === null) {
    cachedSpecTextDecoder = (
      require("@exodus/bytes/encoding.js") as {
        readonly TextDecoder: SpecTextDecoderConstructor;
      }
    ).TextDecoder;
  }
  return cachedSpecTextDecoder;
}

globalThis.TextDecoder = new Proxy(globalThis.TextDecoder, {
  construct(NativeTextDecoder, args: ConstructorParameters<typeof TextDecoder>) {
    try {
      return new NativeTextDecoder(...args);
    } catch (nativeError) {
      try {
        const SpecTextDecoder = loadSpecTextDecoder();
        return new SpecTextDecoder(...args);
      } catch {
        throw nativeError;
      }
    }
  },
});
