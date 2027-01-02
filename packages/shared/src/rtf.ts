export const RTF_CHARACTERS: ReadonlyMap<string, string> = new Map([
  ["endash", "–"],
  // oxlint-disable-next-line checode/no-em-dash-copy -- Preserve the RTF document's punctuation.
  ["emdash", "\u2014"],
  ["enspace", "\u2002"],
  ["emspace", "\u2003"],
  ["qmspace", "\u2005"],
  ["lquote", "‘"],
  ["rquote", "’"],
  ["ldblquote", "“"],
  ["rdblquote", "”"],
  ["bullet", "•"],
  ["zwbo", "\u200b"],
  ["zwnbo", "\u2060"],
  ["zwj", "\u200d"],
  ["zwnj", "\u200c"],
  ["ltrmark", "\u200e"],
  ["rtlmark", "\u200f"],
  ["~", "\u00a0"],
  ["_", "\u2011"],
]);

const MAC_CYRILLIC = "x-mac-cyrillic";

const FONT_CODE_PAGES = new Map([
  [0, "windows-1252"],
  [77, "macintosh"],
  [89, MAC_CYRILLIC],
  [128, "shift_jis"],
  [129, "euc-kr"],
  [134, "gbk"],
  [136, "big5"],
  [161, "windows-1253"],
  [162, "windows-1254"],
  [163, "windows-1258"],
  [177, "windows-1255"],
  [178, "windows-1256"],
  [186, "windows-1257"],
  [204, "windows-1251"],
  [222, "windows-874"],
  [238, "windows-1250"],
  [255, "ibm866"],
]);

const RTF_CODE_PAGES = new Map([
  [0, "windows-1252"],
  [866, "ibm866"],
  [874, "windows-874"],
  [932, "shift_jis"],
  [936, "gbk"],
  [949, "euc-kr"],
  [950, "big5"],
  [10000, "macintosh"],
  [10007, MAC_CYRILLIC],
  [20866, "koi8-r"],
  [21866, "koi8-u"],
  [28591, "iso-8859-1"],
  [28592, "iso-8859-2"],
  [28593, "iso-8859-3"],
  [28594, "iso-8859-4"],
  [28595, "iso-8859-5"],
  [28596, "iso-8859-6"],
  [28597, "iso-8859-7"],
  [28598, "iso-8859-8"],
  [28599, "iso-8859-9"],
  [28603, "iso-8859-13"],
  [28605, "iso-8859-15"],
  [54936, "gb18030"],
  [65001, "utf-8"],
]);

export type RtfDecoder = { readonly decode: (bytes: Uint8Array) => string };

// TextDecoder has no IBM437 or IBM850 label. Bytes below 0x80 are ASCII in both;
// the upper halves come from unicode.org/Public/MAPPINGS/VENDORS/MICSFT/PC/.
const DOS_US =
  "ÇüéâäàåçêëèïîìÄÅ" +
  "ÉæÆôöòûùÿÖÜ¢£¥₧ƒ" +
  "áíóúñÑªº¿⌐¬½¼¡«»" +
  "░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
  "└┴┬├─┼╞╟╚╔╩╦╠═╬╧" +
  "╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩" +
  "≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";
const DOS_MULTILINGUAL =
  "ÇüéâäàåçêëèïîìÄÅ" +
  "ÉæÆôöòûùÿÖÜø£Ø×ƒ" +
  "áíóúñÑªº¿®¬½¼¡«»" +
  "░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐" +
  "└┴┬├─┼ãÃ╚╔╩╦╠═╬¤" +
  "ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀" +
  "ÓßÔÒõÕµþÞÚÛÙýÝ¯´" +
  "\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0";

function dosRtfDecoder(high: string): RtfDecoder {
  return {
    decode: (bytes) => {
      let text = "";
      for (const byte of bytes)
        text += byte < 0x80 ? String.fromCharCode(byte) : high.charAt(byte - 0x80);
      return text;
    },
  };
}
export const dosUsDecoder = dosRtfDecoder(DOS_US);
export const dosMultilingualDecoder = dosRtfDecoder(DOS_MULTILINGUAL);

const rtfDecoders = new Map<string, RtfDecoder>();

function rtfDecoder(label: string): RtfDecoder {
  const cached = rtfDecoders.get(label);
  if (cached) return cached;
  // Each decode reads a text fragment that can begin with a literal U+FEFF.
  const decoder = new TextDecoder(label, { ignoreBOM: true });
  // Microsoft CP10007 uses these three characters where the WHATWG decoder uses Mac OS 9 mappings.
  const resolved: RtfDecoder =
    label !== MAC_CYRILLIC
      ? decoder
      : {
          decode: (bytes) =>
            decoder.decode(bytes).replaceAll("Ґ", "¢").replaceAll("ґ", "∂").replaceAll("€", "¤"),
        };
  rtfDecoders.set(label, resolved);
  return resolved;
}

export function rtfFontDecoder(charset: number) {
  const label = FONT_CODE_PAGES.get(charset);
  return label ? rtfDecoder(label) : undefined;
}

export function rtfCodePageDecoder(value: number): RtfDecoder | undefined {
  if (value === 437) return dosUsDecoder;
  if (value === 850) return dosMultilingualDecoder;
  const label =
    RTF_CODE_PAGES.get(value) ?? (value >= 1250 && value <= 1258 ? `windows-${value}` : undefined);
  return label ? rtfDecoder(label) : undefined;
}
