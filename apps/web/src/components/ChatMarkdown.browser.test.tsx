import {
  AuthStandardClientScopes,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
} from "@cheche/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import "../index.css";

import { __setClientSettingsForTests } from "../hooks/useSettings";
import { filesystemEnvironment } from "../state/filesystem";
import { serverEnvironment } from "../state/server";

const { workspaceSearch, filesystemMetadata } = vi.hoisted(() => ({
  workspaceSearch: vi.fn(),
  filesystemMetadata: vi.fn(),
}));
vi.mock(import("../state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: ((family: unknown) =>
    family === filesystemEnvironment.getMetadata ? filesystemMetadata : workspaceSearch) as never,
}));

vi.mock(import("../state/session"), async (original) => {
  const granted = new Set<string>(AuthStandardClientScopes);
  const hasScope = (environmentId: unknown, scope: string) =>
    environmentId !== null && granted.has(scope);
  return {
    ...(await original()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
  };
});
vi.mock(import("../remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));

import ChatMarkdown from "./ChatMarkdown";
import {
  chatMarkdownClipboardPayload,
  serializeRenderedMarkdownFragment,
} from "../markdown-clipboard";

const NO_CONFIG_ATOM = Atom.make(null);
const MODELS_CONFIG_ATOM = Atom.make({
  environment: { platform: { os: "darwin" }, capabilities: {} },
  availableEditors: [],
  settings: { providerInstances: {} },
  providers: [
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      models: [{ slug: "gpt-6.1", name: "GPT-6.1", isCustom: false, capabilities: {} }],
    },
  ],
});

function setup() {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, mathRenderingEnabled: false });
  workspaceSearch.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
  filesystemMetadata.mockReset().mockResolvedValue(AsyncResult.success({ entries: [null] }));
  return vi
    .spyOn(serverEnvironment, "configValueAtom")
    .mockImplementation(
      (environmentId) =>
        (environmentId === "models" ? MODELS_CONFIG_ATOM : NO_CONFIG_ATOM) as never,
    );
}

function renderText(text: string, props: Partial<Parameters<typeof ChatMarkdown>[0]> = {}) {
  return render(<ChatMarkdown cwd="/tmp/project" text={text} {...props} />);
}

function buttonsLabelled(container: HTMLElement, label: string) {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].filter(
    (button) => button.getAttribute("aria-label") === label,
  );
}

describe("ChatMarkdown favicon privacy", () => {
  it("suppresses private link images while preserving public links across updates", async () => {
    setup();
    const markdown = (url: string) => <ChatMarkdown cwd="/tmp/project" text={`[Link](${url})`} />;
    await using screen = await render(markdown("https://example.com"));
    const { container, rerender } = screen;
    expect([...container.querySelectorAll("img")].map((image) => image.src)).toEqual([
      "https://www.google.com/s2/favicons?domain=example.com&sz=32",
    ]);
    for (const url of ["http://192.168.1.10:8080", "http://localhost:3000", "http://home.arpa"]) {
      await rerender(markdown(url));
      expect(container.querySelectorAll("img")).toHaveLength(0);
    }
    await rerender(markdown("https://example.com"));
    expect(container.querySelectorAll("img")).toHaveLength(1);
    await rerender(markdown("https://github.com/Oliver649453661/checode/pull/1"));
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector("a svg")).not.toBeNull();
  });
});

describe("ChatMarkdown copy", () => {
  it("runs only a complete single-line shell block after a click", async () => {
    setup();
    const onRunShellCommand = vi.fn();
    const message = (text: string, isStreaming = false) => (
      <ChatMarkdown
        cwd="/tmp/project"
        text={text}
        isStreaming={isStreaming}
        onRunShellCommand={onRunShellCommand}
      />
    );
    await using screen = await render(message("```bash\necho hello\n```", true));
    const { container, rerender } = screen;
    const runButtons = () => buttonsLabelled(container, "Run in terminal");
    expect(runButtons()).toHaveLength(0);

    await rerender(message("```bash\necho hello\n```"));
    await act(async () => runButtons()[0]!.click());
    expect(onRunShellCommand).toHaveBeenCalledExactlyOnceWith("echo hello");

    for (const text of [
      "~~~bash\necho tilde\n~~~",
      "> ```bash\n> echo quote\n> ```",
      "````bash\necho four\n````",
      "- Command\n\n  ```bash\n  echo list\n  ```",
      "```bash\r\necho crlf\r\n```\r",
    ]) {
      await rerender(message(text));
      expect(runButtons()).toHaveLength(1);
    }

    for (const text of [
      "```bash\necho one\necho two\n```",
      "```typescript\necho hello\n```",
      "```bash\n\n```",
      "```bash\necho hello\n\n```",
      "```bash\necho hello\\\n```",
      "```bash\necho safe \u202e#\n```",
      "```bash\necho incomplete",
      "~~~bash\necho incomplete",
      "````bash\necho incomplete\n```",
      '<pre><code class="language-bash">echo html</code></pre>',
    ]) {
      await rerender(message(text));
      expect(runButtons()).toHaveLength(0);
    }
  });

  describe("ChatMarkdown copy", () => {
    it("copies part of inline code without prose escapes", async () => {
      setup();
      await using screen = await renderText("Read `items[0]*_x` and a*b*c.");
      const code = screen.container.querySelector("p code")!.firstChild!;
      const range = document.createRange();
      range.setStart(code, 0);
      range.setEnd(code, "items[0]*_".length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      expect(chatMarkdownClipboardPayload(selection)?.text).toBe("items[0]*_");
    });

    it.each([
      {
        source: "10. First\n11. Second\n12. Third\n\nAfter.",
        from: "Second",
        text: "11. Second\n12. Third\n\nAfter.",
      },
      {
        source: "1. Outer\n2. Next\n   1. Inner\n   2. Deeper\n\nAfter.",
        from: "Deeper",
        text: "2. 2. Deeper\n\nAfter.",
      },
      {
        source: "- Install\n- Configure\n- Deploy",
        from: "Configure",
        to: "Deploy",
        text: "- Configure\n- Deploy",
      },
    ])("copies $text with the markers its list shows", async ({ source, from, to, text }) => {
      setup();
      await using screen = await renderText(source);
      const itemText = (shown: string) =>
        [...screen.container.querySelectorAll("li")]
          .flatMap((item) => [...item.childNodes])
          .find((node) => node.nodeType === Node.TEXT_NODE && node.textContent === shown)!;
      const end = to
        ? itemText(to)
        : [...screen.container.querySelectorAll("p")].at(-1)!.firstChild!;
      const range = document.createRange();
      range.setStart(itemText(from), 0);
      range.setEnd(end, end.textContent!.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const payload = chatMarkdownClipboardPayload(selection);
      expect(payload?.text).toBe(text);
      // Rich paste reads back as the same list.
      expect(
        serializeRenderedMarkdownFragment(
          new DOMParser().parseFromString(payload!.html, "text/html").body,
        ),
      ).toBe(text);
    });

    it.each([
      {
        label: "the full table",
        from: "Name",
        to: "20",
        text: "| Name | Role | Score |\n| --- | :---: | ---: |\n| Alice | Engineer | 10 |\n| Bob | Designer | 20 |",
        cells: 9,
      },
      {
        label: "cells from a middle column into the next row",
        from: "Engineer",
        to: "20",
        text: "|  | Engineer | 10 |\n| --- | :---: | ---: |\n| Bob | Designer | 20 |",
        cells: 6,
      },
      {
        label: "cells from a nested table's second cell into the next outer row",
        source:
          "<table><tr><td><table><tr><td>I1</td><td>I2</td></tr></table></td><td>O1</td></tr><tr><td>O2</td><td>O3</td></tr></table>",
        from: "I2",
        to: "O3",
        text: "| \\| I2 \\| \\| --- \\| | O1 |\n| --- | --- |\n| O2 | O3 |",
        cells: 5,
      },
    ])(
      "copies $label from a rendered table",
      async ({
        source = "| Name | Role | Score |\n| :--- | :---: | ---: |\n| Alice | Engineer | 10 |\n| Bob | Designer | 20 |",
        from,
        to,
        text,
        cells,
      }) => {
        setup();
        await using screen = await renderText(source);
        const cellNode = (shown: string) => {
          const cell = [...screen.container.querySelectorAll("th, td, p")].find(
            (cell) => cell.textContent === shown,
          )!;
          return cell.firstChild ?? cell;
        };
        const end = cellNode(to);
        const range = document.createRange();
        range.setStart(cellNode(from), 0);
        range.setEnd(end, end.textContent!.length);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);

        const payload = chatMarkdownClipboardPayload(selection);
        expect(payload?.text).toBe(text);
        const pasted = new DOMParser().parseFromString(payload!.html, "text/html");
        expect(serializeRenderedMarkdownFragment(pasted.body)).toBe(text);
        expect(pasted.querySelectorAll("table th, table td")).toHaveLength(cells);
      },
    );
  });

  describe("ChatMarkdown editor deep links", () => {
    const hrefs = (container: HTMLElement) =>
      [...container.querySelectorAll("a")].map((link) => link.getAttribute("href"));

    it("keeps local editor file links", async () => {
      setup();
      await using screen = await renderText(
        "[file.md line 3](cursor://file/Users/me/repo/file.md:3) and [same](vscode://file/Users/me/repo/file.md:3:7)",
      );
      expect(hrefs(screen.container)).toEqual([
        "cursor://file/Users/me/repo/file.md:3",
        "vscode://file/Users/me/repo/file.md:3:7",
      ]);
    });

    it("still drops other editor links and unknown schemes", async () => {
      setup();
      await using screen = await renderText(
        "[prompt](cursor://anysphere.cursor-deeplink/prompt?text=hi) [user](cursor://me@file/Users/me/file.md) [unknown](foo://file/Users/me/file.md)",
      );
      expect(screen.container.innerHTML).not.toContain("://");
      expect(hrefs(screen.container).filter(Boolean)).toEqual([]);
    });
  });
});

describe("ChatMarkdown Windows file links", () => {
  const environmentId = EnvironmentId.make("env-windows");
  const renderWindows = (text: string, parseRawHtml: boolean) =>
    renderText(text, {
      cwd: "C:/Users/shawn/project",
      environmentId,
      lineBreaks: !parseRawHtml,
      parseRawHtml,
    });
  const fileHrefs = (container: HTMLElement) =>
    [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) =>
      chip.getAttribute("href"),
    );

  it("still rejects unsafe schemes", async () => {
    setup();
    for (const parseRawHtml of [true, false]) {
      await using screen = await renderWindows(
        "[unsafe](javascript:alert(1)) and [unknown](d:alert(1))",
        parseRawHtml,
      );
      const { container } = screen;
      expect(container.innerHTML).not.toContain("javascript:");
      expect(container.innerHTML).not.toContain("d:alert");
      expect(fileHrefs(container)).toEqual([]);
    }
  });
});
