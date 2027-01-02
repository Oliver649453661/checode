import { detectPastedSecret } from "@cheche/client-runtime/secret-request";
import { expect, it, vi } from "vite-plus/test";
import { maskBroadcastText } from "./useBroadcastMode";

it("masks pasted and streamed credentials without editing the underlying message", async () => {
  const editor = document.createElement("p");
  editor.contentEditable = "true";
  editor.textContent = "Contact demo@example.org";
  document.body.append(editor);
  using _editor = { [Symbol.dispose]: () => editor.remove() };
  const field = document.createElement("input");
  document.body.append(field);
  using _field = { [Symbol.dispose]: () => field.remove() };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  const expectFieldMasked = (masked: boolean) =>
    vi.waitFor(() => expect(field.hasAttribute("data-broadcast-mask")).toBe(masked));
  field.setAttribute("value", "192.0.2.1");
  await expectFieldMasked(true);
  field.removeAttribute("value");
  await expectFieldMasked(false);
  field.value = "demo@example.org";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await expectFieldMasked(true);
  field.value = "public";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await expectFieldMasked(false);
  const expectMasked = (...expected: string[]) =>
    vi.waitFor(() => {
      const masked = Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
        range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
      );
      expect(masked).toEqual(expected);
    });
  await expectMasked("demo@example.org");
  const text = document.createTextNode(" at 192.0.2.1");
  editor.append(text);
  await expectMasked("demo@example.org", "192.0.2.1");
  text.data = " sk-ant-api03-fakeSecret";
  await expectMasked("demo@example.org", "sk-ant-api03-fakeSecret");
  await vi.waitFor(() =>
    expect(editor.textContent).toBe("Contact demo@example.org sk-ant-api03-fakeSecret"),
  );
  const suffix = document.createElement("strong");
  suffix.textContent = "example.org";
  editor.replaceChildren("demo@", suffix);
  await expectMasked("demo@", "example.org");
  const token = (length: number) => "aBC3dE7f".repeat(10).slice(0, length);
  const keys = [
    `gsk_${token(52)}`,
    `xai-${token(80)}`,
    `rk_live_${token(24)}`,
    `pplx-${token(48)}`,
    `r8_${token(37)}`,
    `lin_api_${token(40)}`,
    `SG.${token(22)}.${token(43)}`,
  ];
  for (const key of keys) expect(detectPastedSecret(key)?.value).toBe(key);
  editor.textContent = keys.join(" ");
  await expectMasked(...keys);
  const preview = document.createElement("div");
  const shadow = preview.attachShadow({ mode: "open" });
  shadow.innerHTML = "<div data-line><span>file@</span><span>example.org</span></div>";
  editor.replaceWith(preview);
  await expectMasked("file@", "example.org");
  const price = document.createElement("span");
  const amount = document.createTextNode("12.50");
  price.append(amount, " USD");
  shadow.replaceChildren(price);
  await expectMasked("12.50", " USD");
  amount.data = "8.00";
  await expectMasked("8.00", " USD");
  shadow.textContent = "192.0.2.1";
  await expectMasked("192.0.2.1");
  preview.remove();
  await expectMasked();
});

it("masks pairing fields and QR codes in a second window and releases its styles and observers on exit", async () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  using _frame = { [Symbol.dispose]: () => frame.remove() };
  const view = frame.contentWindow!;
  const doc = frame.contentDocument!;
  const qr = doc.createElement("span");
  qr.setAttribute("data-broadcast-private", "");
  const code = doc.createElement("input");
  code.setAttribute("data-broadcast-field", "");
  code.value = "fixture pairing code";
  const host = doc.createElement("div");
  const shadow = host.attachShadow({ mode: "open" });
  shadow.textContent = "demo@example.org";
  doc.body.append(qr, code, host);
  const stop = maskBroadcastText(doc)!;
  expect(view.getComputedStyle(qr).visibility).toBe("hidden");
  expect(view.getComputedStyle(code).getPropertyValue("-webkit-text-security")).toBe("disc");
  expect(code.value).toBe("fixture pairing code");
  expect(shadow.adoptedStyleSheets).toHaveLength(1);
  stop();
  expect(view.getComputedStyle(qr).visibility).toBe("visible");
  expect(shadow.adoptedStyleSheets).toHaveLength(0);
  expect(doc.querySelector("[data-broadcast-highlight]")).toBeNull();
  code.value = "demo@example.org";
  code.dispatchEvent(new Event("input", { bubbles: true }));
  expect(code.hasAttribute("data-broadcast-mask")).toBe(false);
});
