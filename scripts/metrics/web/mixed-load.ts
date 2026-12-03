/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { Browser, Page } from "playwright-core";

export const mixedTerminalProgram = [
  "process.stdin.setRawMode?.(true); process.stdin.resume();",
  "let tick=0;const timer=setInterval(()=>process.stdout.write('MIXT'+(++tick)+'!\\r\\n'),180);",
  "process.stdin.on('data',data=>{for(const byte of data){if(byte===3){clearInterval(timer);process.exit(0)}process.stdout.write('MIXE'+byte+'!\\r\\n')}});",
].join("\n");

interface Probe {
  stallMs: number;
  tick: number;
  echo: Record<string, number>;
  frames: number;
  ack: number | null;
  request: string | null;
  lastRow: string;
  wireTail: string;
  token: string;
  userAt: number | null;
  assistantAt: number | null;
}
declare global {
  interface Window {
    __cheMixed: Probe;
  }
}
const editor = '.ProseMirror[contenteditable="true"]';
function installProbe() {
  const state: Probe = (window.__cheMixed = {
    stallMs: 0,
    tick: 0,
    echo: {},
    frames: 0,
    ack: null,
    request: null,
    lastRow: "",
    wireTail: "",
    token: "",
    userAt: null,
    assistantAt: null,
  });
  const stall = () => {
    if (state.stallMs <= 0) return;
    const limit = performance.now() + state.stallMs;
    while (performance.now() < limit) {
      /* Deliberate benchmark-only renderer stall. */
    }
  };
  document.addEventListener("beforeinput", stall, true);
  let frame = 0;
  const next = (at: number) => {
    if (frame && at - frame > 50) state.frames++;
    frame = at;
    requestAnimationFrame(next);
  };
  requestAnimationFrame(next);
  const fill = CanvasRenderingContext2D.prototype.fillText;
  const buffers = new WeakMap<CanvasRenderingContext2D, { x: number; y: number; text: string }>();
  CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
    if (maxWidth === undefined) fill.call(this, text, x, y);
    else fill.call(this, text, x, y, maxWidth);
    const old = buffers.get(this);
    const row = ((old !== undefined && old.y === y && x > old.x ? old.text : "") + text).slice(-64);
    buffers.set(this, { x, y, text: row });
    if (row.trim().length > 2) state.lastRow = row;
    if (!text.includes("!")) return;
    const marker = /MIX([TE])(\d+)!$/.exec(row);
    if (marker?.[1] === "T") state.tick = Math.max(state.tick, Number(marker[2]));
    if (marker?.[1] === "E" && state.echo[marker[2]!] === undefined)
      state.echo[marker[2]!] = performance.now();
  };
  const send = WebSocket.prototype.send;
  const observed = new WeakSet<WebSocket>();
  const frames = (data: unknown): Record<string, unknown>[] => {
    if (typeof data !== "string") return [];
    try {
      const v = JSON.parse(data);
      return Array.isArray(v) ? v : [v];
    } catch {
      return [];
    }
  };
  WebSocket.prototype.send = function (data) {
    if (!observed.has(this)) {
      observed.add(this);
      this.addEventListener("message", (event) => {
        if (typeof event.data === "string" && /terminalId|terminal\\.attach/.test(event.data))
          state.wireTail = event.data.slice(-1600);
        if (state.request === null || state.ack !== null) return;
        for (const f of frames(event.data))
          if (
            f._tag === "Exit" &&
            String(f.requestId) === state.request &&
            (f.exit as { _tag?: string } | undefined)?._tag === "Success"
          )
            state.ack = performance.now();
      });
    }
    if (state.token && typeof data === "string" && data.includes(state.token))
      for (const f of frames(data)) {
        if (
          f._tag === "Request" &&
          typeof f.tag === "string" &&
          /dispatch|launchThread/i.test(f.tag)
        )
          state.request = String(f.id);
      }
    return send.call(this, data);
  };
  new MutationObserver(() => {
    if (!state.token || state.assistantAt !== null) return;
    const user = [...document.querySelectorAll('[data-message-role="user"]')].find((e) =>
      e.textContent?.includes(state.token),
    );
    if (!user) return;
    state.userAt ??= performance.now();
    if (
      [...document.querySelectorAll('[data-message-role="assistant"]')].some(
        (e) =>
          (user.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
          e.textContent?.trim(),
      )
    )
      state.assistantAt = performance.now();
  }).observe(document, { childList: true, subtree: true, characterData: true });
}
function distribution(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) =>
    sorted.length ? Math.round(sorted[Math.ceil(p * sorted.length) - 1]! * 10) / 10 : null;
  return { samples: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}
async function openTerminal(page: Page) {
  await page.getByRole("button", { name: "Toggle terminal drawer", exact: true }).click();
  const input = page.getByLabel("Terminal input", { exact: true }).first();
  await input.focus();
  await page
    .waitForFunction(() => window.__cheMixed.lastRow.length > 0, undefined, { timeout: 5000 })
    .catch(() => null);
  await page.keyboard.type("node mixed-output.cjs", { delay: 40 });
  await page.keyboard.press("Enter");
  try {
    await page.waitForFunction(() => window.__cheMixed.tick > 0, undefined, { timeout: 15_000 });
  } catch {
    const diagnostic = await page.evaluate(() => ({
      lastRow: window.__cheMixed.lastRow,
      frames: window.__cheMixed.wireTail,
      terminal: document.querySelector("[data-terminal-owner]")?.textContent?.slice(-450),
      canvas: document.querySelectorAll("canvas").length,
    }));
    throw new Error("Terminal streamer did not paint: " + JSON.stringify(diagnostic));
  }
  return input;
}
export async function measureMixedInteraction(
  browser: Browser,
  seed: {
    origin: string;
    pairingUrl: string;
    environmentId: string;
    mixedThreadIds: readonly string[];
    threadId: (name: "hub" | "short") => string;
  },
  samples: number,
  inputStallMs = 0,
  switchThreadId = seed.threadId("hub"),
) {
  const context = await browser.newContext({
    locale: "en-US",
    viewport: { width: 1440, height: 960 },
  });
  try {
    await context.addInitScript(installProbe);
    const pair = await context.newPage();
    await pair.goto(seed.pairingUrl);
    await pair.locator("[data-sidebar-row]").first().waitFor({ timeout: 90_000 });
    const url = (id: string) =>
      `${seed.origin}/${encodeURIComponent(seed.environmentId)}/${encodeURIComponent(id)}`;
    const background = await Promise.all(
      seed.mixedThreadIds.map(async (id) => {
        const tab = await context.newPage();
        await tab.goto(url(id));
        await tab.locator(editor).first().waitFor();
        await openTerminal(tab);
        return tab;
      }),
    );
    const observe = (tab: Page) =>
      tab.evaluate(() => ({
        tick: window.__cheMixed.tick,
        step: Math.max(
          0,
          ...[...document.querySelectorAll('[data-message-role="assistant"]')].flatMap((el) =>
            Array.from((el.textContent ?? "").matchAll(/Step (\d+):/g), (m) => Number(m[1])),
          ),
        ),
      }));
    const before = await Promise.all(background.map(observe));
    const front = await context.newPage();
    const started = performance.now();
    await front.goto(url(seed.threadId("short")));
    const composer = front.locator(editor).first();
    await composer.click();
    const coldInputMs = performance.now() - started;
    const switched = performance.now();
    await front
      .locator(`[data-sidebar-row="${seed.environmentId}:${switchThreadId}"]`)
      .first()
      .click();
    await front.waitForURL(url(switchThreadId));
    await composer.click();
    const switchInputMs = performance.now() - switched;
    const initialFrames = await front.evaluate((ms) => {
      window.__cheMixed.stallMs = ms;
      return window.__cheMixed.frames;
    }, inputStallMs);
    const keys = Array.from({ length: samples }, (_, i) => String.fromCharCode(33 + i));
    const inputMs: number[] = [];
    const ttyMs: number[] = [];
    for (const key of keys) {
      const previous = await composer.innerText();
      const at = await front.evaluate(() => performance.now());
      await front.keyboard.insertText(key);
      const echo = await front
        .waitForFunction(
          ({ q, text }) =>
            (document.querySelector(q)?.textContent ?? "").includes(text)
              ? performance.now()
              : false,
          { q: editor, text: previous.trimEnd() + key },
          { timeout: 1500, polling: "raf" },
        )
        .catch(() => null);
      if (echo) {
        inputMs.push(Number(await echo.jsonValue()) - at);
        await echo.dispose();
      }
    }
    await composer.press("ControlOrMeta+a");
    await composer.press("Backspace");
    const terminal = await openTerminal(front);
    for (const key of keys) {
      const code = String(key.charCodeAt(0));
      const at = await front.evaluate(() => performance.now());
      await terminal.focus();
      await front.keyboard.type(key);
      const echo = await front
        .waitForFunction((k) => window.__cheMixed.echo[k] ?? false, code, {
          timeout: 1500,
          polling: "raf",
        })
        .catch(() => null);
      if (echo) {
        ttyMs.push(Number(await echo.jsonValue()) - at);
        await echo.dispose();
      }
    }
    const token = "mixed-feedback-" + Math.round(performance.now());
    await composer.click();
    await front.keyboard.insertText(token);
    const sent = await front.evaluate((token) => {
      window.__cheMixed.token = token;
      return performance.now();
    }, token);
    await front.keyboard.press("Enter");
    await front
      .waitForFunction(
        () =>
          window.__cheMixed.userAt !== null &&
          window.__cheMixed.ack !== null &&
          window.__cheMixed.assistantAt !== null,
        undefined,
        { timeout: 20_000 },
      )
      .catch(() => null);
    const state = await front.evaluate(() => window.__cheMixed);
    const after = await Promise.all(background.map(observe));
    const terminals = after.filter((item, i) => item.tick > before[i]!.tick).length;
    const chats = after.filter((item, i) => item.step > before[i]!.step).length;
    const elapsed = (time: number | null) =>
      time === null ? null : Math.round((time - sent) * 10) / 10;
    return {
      valid:
        terminals === background.length &&
        chats === background.length &&
        inputMs.length === samples &&
        ttyMs.length === samples &&
        state.ack !== null &&
        state.userAt !== null &&
        state.assistantAt !== null,
      requestedStreams: background.length,
      activeTerminals: terminals,
      activeChats: chats,
      requestedSamples: samples,
      coldInputMs,
      switchInputMs,
      composerEcho: distribution(inputMs),
      terminalEcho: distribution(ttyMs),
      missedComposer: samples - inputMs.length,
      missedTerminal: samples - ttyMs.length,
      framesOver50ms: state.frames - initialFrames,
      localFeedbackMs: elapsed(state.userAt),
      commandAckMs: elapsed(state.ack),
      firstProviderOutputMs: elapsed(state.assistantAt),
    };
  } finally {
    await context.close();
  }
}
