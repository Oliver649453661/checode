import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@cheche/contracts";
import { mFallback } from "gt-i18n";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { M } from "gt-i18n";

import {
  formatThreadLink,
  guessThreadLinkRef,
  hostedThreadLink,
  parseThreadLinkHref,
  replaceThreadLinks,
  threadLinkCandidates,
  threadLinkLabelText,
  threadLinkRefs,
} from "./threadLinks.ts";
import { relabelThreadLinks } from "./threadLinksCopy.ts";

const ref = (environmentId: string, threadId = "chat-1") => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});
const v1 = (threadId: string) => ({ environmentId: null, threadId: ThreadId.make(threadId) });
const local = EnvironmentId.make("local");
const titlesIn =
  (titles: Record<string, Record<string, string>>) =>
  ({ environmentId, threadId }: ScopedThreadRef) =>
    titles[environmentId]?.[threadId];
const japanese: M = (encodedMsg, options) => {
  const english = mFallback(encodedMsg, options);
  return (
    english === "Thread no longer available" ? "スレッドは利用できなくなりました" : english
  ) as typeof english;
};

describe("thread link destinations", () => {
  it("names a v1 link's thread in the message's environment, as written and then decoded", () => {
    expect(threadLinkCandidates(v1("provider%3A1"), local)).toEqual([
      ref("local", "provider%3A1"),
      ref("local", "provider:1"),
    ]);
  });

  it("opens a v2 link only in its own environment", () => {
    const there = ref("there", "a%3A1");
    expect(threadLinkCandidates(there, local)).toEqual([there, ref("there", "a:1")]);
    expect(guessThreadLinkRef(there, [ref("elsewhere", "a%3A1"), ref("elsewhere", "a:1")])).toBe(
      null,
    );
  });
});

describe("thread links", () => {
  it("takes the ids verbatim, percent escapes included", () => {
    expect(parseThreadLinkHref("che-thread://v1/mcp:1234")).toEqual(v1("mcp:1234"));
    expect(parseThreadLinkHref("che-thread://v1/thread:delegated-task:mcp%3A1")).toEqual(
      v1("thread:delegated-task:mcp%3A1"),
    );
    expect(parseThreadLinkHref("che-thread://v2/env-1/thread:a/b%3A1")).toEqual(
      ref("env-1", "thread:a/b%3A1"),
    );
  });

  it("rejects other links and an empty id", () => {
    expect(parseThreadLinkHref("https://checode.dev")).toBeNull();
    expect(parseThreadLinkHref("che-thread://v1/")).toBeNull();
    expect(parseThreadLinkHref("che-thread://v1/ ")).toBeNull();
    expect(parseThreadLinkHref("che-thread://v2/env-1")).toBeNull();
    expect(parseThreadLinkHref("che-thread://v2/env-1/")).toBeNull();
    expect(parseThreadLinkHref("che-thread://v2//chat-1")).toBeNull();
  });

  it("titles a v2 link from its own environment and writes it with that title", () => {
    const title = titlesIn({ local: { t1: "Here" }, there: { t1: "There" } });
    expect(
      relabelThreadLinks(
        "<che-thread://v2/there/t1> and [old](che-thread://v2/local/t1)",
        local,
        title,
      ),
    ).toBe("[There](che-thread://v2/there/t1) and [Here](che-thread://v2/local/t1)");
  });

  it("turns a v2 link it cannot resolve into plain text, never the raw link", () => {
    expect(
      relabelThreadLinks(
        "<che-thread://v2/there/t1>, <che-thread://v2/local/t1>, [Old title](che-thread://v2/there/t1)",
        local,
        () => undefined,
      ),
    ).toBe("Thread on another machine, Thread no longer available, Old title");
    expect(relabelThreadLinks("[Old](che-thread://v1/t1)", local, () => undefined)).toBe(
      "[Old](che-thread://v1/t1)",
    );
    expect(relabelThreadLinks("See <che-thread://v1/gone>", local, () => undefined, japanese)).toBe(
      "See スレッドは利用できなくなりました",
    );
  });

  it("shows a title with square brackets as written", () => {
    const relabeled = relabelThreadLinks(
      "See <che-thread://v2/local/t1>",
      local,
      () => "[Project] Set up API key",
    );
    const text = (node: Nodes): string =>
      "value" in node ? node.value : "children" in node ? node.children.map(text).join("") : "";
    const links: string[] = [];
    const visit = (node: Nodes) => {
      if (node.type === "link") links.push(text(node));
      else if ("children" in node) node.children.forEach(visit);
    };
    visit(unified().use(remarkParse).parse(relabeled));
    expect(links).toEqual(["[Project] Set up API key"]);
  });

  it("leaves links inside code spans and fences as written", () => {
    const markdown = [
      "Live [old](che-thread://v1/t1), literal `[old](che-thread://v1/t1)`.",
      "```md",
      "<che-thread://v2/local/t1>",
      "```",
      "After <che-thread://v2/local/t1>",
    ].join("\n");
    expect(relabelThreadLinks(markdown, local, () => "New")).toBe(
      [
        "Live [New](che-thread://v1/t1), literal `[old](che-thread://v1/t1)`.",
        "```md",
        "<che-thread://v2/local/t1>",
        "```",
        "After [New](che-thread://v2/local/t1)",
      ].join("\n"),
    );
    const nested = [
      "> > ```md",
      ">> <che-thread://v2/local/t1>",
      ">>```",
      "> > <che-thread://v2/local/t1>",
    ];
    expect(relabelThreadLinks(nested.join("\n"), local, () => "New")).toBe(
      [...nested.slice(0, 3), "> > [New](che-thread://v2/local/t1)"].join("\n"),
    );
    const deepNested = "> > > > > ```\n> > > > > <che-thread://v2/local/t1> ```";
    expect(relabelThreadLinks(deepNested, local, () => "New")).toBe(deepNested);
    const labels: Array<string | undefined> = [];
    const separated = "[Label\u2028> > example](che-thread://v1/t1)";
    expect(replaceThreadLinks(separated, (_link, label) => void labels.push(label))).toBe(
      separated,
    );
    expect(labels).toEqual(["Label\u2028> > example"]);
    for (const escaped of [
      "\\``<che-thread://v2/env-1/t1>`",
      "\\```<che-thread://v2/env-1/t1>``",
    ]) {
      expect(threadLinkRefs(escaped, local)).toEqual([]);
    }
    const indented = "    <che-thread://v2/local/demo>\n\nSee <che-thread://v2/local/prose>";
    expect(threadLinkRefs(indented, local)).toEqual([ref("local", "prose")]);
    expect(relabelThreadLinks(indented, local, () => "New")).toBe(
      "    <che-thread://v2/local/demo>\n\nSee [New](che-thread://v2/local/prose)",
    );
    expect(relabelThreadLinks("\t<che-thread://v2/local/demo>", local, () => "New")).toBe(
      "\t<che-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks(">     <che-thread://v2/local/demo>", local, () => "New")).toBe(
      ">     <che-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks("Intro\n    <che-thread://v2/local/prose>", local, () => "New")).toBe(
      "Intro\n    [New](che-thread://v2/local/prose)",
    );
    // Code spans and autolinks bind tighter than link brackets.
    for (const literal of [
      "See [label `](che-thread://v2/local/t1)`",
      "[see <https://example.com/a](che-thread://v2/local/t1)>",
    ]) {
      expect(relabelThreadLinks(literal, local, () => "New")).toBe(literal);
    }
    expect(
      relabelThreadLinks(
        "Note [x `a](b)` see <che-thread://v2/local/t1> in `src/app.ts`",
        local,
        () => "New",
      ),
    ).toBe("Note [x `a](b)` see [New](che-thread://v2/local/t1) in `src/app.ts`");
  });

  it("lists the threads a message's links can name, outside code", () => {
    expect(
      threadLinkRefs(
        "<che-thread://v2/there/t1> [a](che-thread://v1/t%3A2) `<che-thread://v2/code/che>`",
        local,
      ),
    ).toEqual([ref("there", "t1"), ref("local", "t%3A2"), ref("local", "t:2")]);
  });

  it("lists a message's thread links on runtimes whose matchAll omits named groups, such as Hermes", () => {
    const matchAll = String.prototype.matchAll;
    using _hermes = vi.spyOn(String.prototype, "matchAll").mockImplementation(function (
      this: string,
      regexp: RegExp,
    ) {
      return matchAll.call(this, regexp).map((match) => {
        delete match.groups;
        return match;
      });
    });
    expect(
      threadLinkRefs("<che-thread://v2/local/t1> [a](che-thread://v2/there/t2)", local),
    ).toEqual([ref("local", "t1"), ref("there", "t2")]);
  });

  it("keeps a title's backslashes and markup characters as written", () => {
    const title = String.raw`C:\*draft [x] snake\_case *em* C:\draft*notes*&copy;[x]`;
    const link = String.raw`[C:&#92;&#42;draft \[x\] snake\\\_case \*em\* C:&#92;draft&#42;notes&#42;&#38;copy;&#91;x&#93;](che-thread://v2/there/t1)`;
    expect(formatThreadLink(ref("there", "t1"), title)).toBe(link);
    expect(threadLinkLabelText(link.slice(1, link.indexOf("](")))).toBe(title);
    expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
    expect(relabelThreadLinks("<che-thread://v2/there/t1>", local, () => title)).toBe(link);
    expect(relabelThreadLinks(link, local, () => title)).toBe(link);
  });

  it("keeps a link whose title ends a drive path with a backslash", () => {
    for (const title of ["C:\\draft\\", "C:\\", "C:\\*draft\\"]) {
      const link = relabelThreadLinks("<che-thread://v2/there/t1>", local, () => title);
      expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
      expect(threadLinkLabelText(link.slice(1, link.lastIndexOf("](")))).toBe(title);
    }
  });

  it("escapes a written label once when it stands in for the title", () => {
    const written = String.raw`[\*draft\* \[Data\] back\\slash](che-thread://v2/there/t1)`;
    expect(relabelThreadLinks(written, local, (_ref, label) => label)).toBe(written);
    expect(relabelThreadLinks(written, local, () => "")).toBe(written);
  });

  it("reads a written label as the text it shows when it stands in for the title", () => {
    const title = (_ref: ScopedThreadRef, label: string | undefined) => label;
    expect(
      relabelThreadLinks("[R&amp;D *notes* `v2`](che-thread://v2/there/t1)", local, title),
    ).toBe("[R\\&D notes v2](che-thread://v2/there/t1)");
    expect(relabelThreadLinks("[# Plan](che-thread://v2/there/t1)", local, title)).toBe(
      "[# Plan](che-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[first\\\nsecond](che-thread://v2/there/t1)", local, title)).toBe(
      "[first second](che-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[![Logo](logo.png)](che-thread://v2/there/t1)", local, title)).toBe(
      "[Logo](che-thread://v2/there/t1)",
    );
  });

  it("writes a titleless autolink that opens that exact thread", () => {
    const link = formatThreadLink(ref("env-1", "thread:delegated-task:mcp%3A1"));
    expect(link).toBe("<che-thread://v2/env-1/thread:delegated-task:mcp%3A1>");
    expect(parseThreadLinkHref(link.slice(1, -1))).toEqual(
      ref("env-1", "thread:delegated-task:mcp%3A1"),
    );
  });
});

describe("hosted thread links", () => {
  it("escapes every id character a sentence or path could claim, and reads it back", () => {
    const thread = ref("env.1", "thread:delegated/mcp%3A1.");
    const link = hostedThreadLink(thread);
    expect(link).toBe("https://app.checode.dev/threads/env%2E1/thread%3Adelegated%2Fmcp%253A1%2E");
    expect(parseThreadLinkHref(link)).toEqual({ ...thread, hosted: true });
    expect(hostedThreadLink(thread, "https://preview.checode.dev/")).toMatch(
      /^https:\/\/preview\.checode\.dev\/threads\//,
    );

    const literal = ref("local", "task%3A1");
    const literalUrl = hostedThreadLink(literal);
    expect(literalUrl).toBe("https://app.checode.dev/threads/local/task%253A1");
    expect(threadLinkCandidates(parseThreadLinkHref(literalUrl)!, local)).toEqual([literal]);
    expect(threadLinkRefs(literalUrl, local)).toEqual([literal]);
    expect(relabelThreadLinks(literalUrl, local, titlesIn({ local: { "task:1": "Other" } }))).toBe(
      "Thread no longer available",
    );
    expect(
      relabelThreadLinks(
        literalUrl,
        local,
        titlesIn({ local: { "task%3A1": "Literal", "task:1": "Other" } }),
      ),
    ).toBe("[Literal](che-thread://v2/local/task%3A1)");
  });

  it("reads only a bare thread path on the hosted app", () => {
    expect(parseThreadLinkHref("https://app.checode.dev/threads/env-1/thread-1")).toEqual({
      ...ref("env-1", "thread-1"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.checode.dev/threads/env.1/task.foo")).toEqual({
      ...ref("env.1", "task.foo"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.checode.dev/threads/local/task.")).toBeNull();
    expect(
      parseThreadLinkHref("https://app.checode.dev/threads/env-1/thread-1?prompt=go"),
    ).toBeNull();
    expect(parseThreadLinkHref("https://app.checode.dev/threads/env-1/thread-1/extra")).toBeNull();
    expect(parseThreadLinkHref("https://app.checode.dev/threads/env-1")).toBeNull();
    expect(parseThreadLinkHref("https://app.checode.dev/env-1/thread-1")).toBeNull();
    expect(parseThreadLinkHref("https://evil.test/threads/env-1/thread-1")).toBeNull();
  });

  it("titles hosted links in every Markdown form and writes them as v2 links", () => {
    const title = titlesIn({ there: { t1: "There" }, local: { "task.foo": "Dotted" } });
    expect(
      relabelThreadLinks(
        [
          "See https://app.checode.dev/threads/there/t1.",
          "See https://app.checode.dev/threads/local/task.foo.",
          "[old](https://app.checode.dev/threads/there/t1)",
          "<https://app.checode.dev/threads/there/t1>",
          "`https://app.checode.dev/threads/there/t1`",
          "https://app.checode.dev/threads/there/t1?prompt=go",
          "https://app.checode.dev/threads/local/task.foo?prompt=go",
          "https://app.checode.dev/threads/local/task.foo/extra",
        ].join("\n"),
        local,
        title,
      ),
    ).toBe(
      [
        "See [There](che-thread://v2/there/t1).",
        "See [Dotted](che-thread://v2/local/task.foo).",
        "[There](che-thread://v2/there/t1)",
        "[There](che-thread://v2/there/t1)",
        "`https://app.checode.dev/threads/there/t1`",
        "https://app.checode.dev/threads/there/t1?prompt=go",
        "https://app.checode.dev/threads/local/task.foo?prompt=go",
        "https://app.checode.dev/threads/local/task.foo/extra",
      ].join("\n"),
    );
    expect(
      relabelThreadLinks("https://app.checode.dev/threads/there/t1", local, () => undefined),
    ).toBe("Thread on another machine");
    expect(threadLinkRefs("Open https://app.checode.dev/threads/there/t%3A1", local)).toEqual([
      ref("there", "t:1"),
    ]);
    expect(threadLinkRefs("https://app.checode.dev/threads/local/task.foo", local)).toEqual([
      ref("local", "task.foo"),
    ]);
    expect(
      threadLinkRefs("https://app.checode.dev/threads/local/task.foo?prompt=go", local),
    ).toEqual([]);
  });

  it("preserves outer scan state when replace re-enters replaceThreadLinks", () => {
    const rewritten = replaceThreadLinks(
      "<che-thread://v1/first> and <che-thread://v1/second>",
      (link) => {
        const nested = replaceThreadLinks(
          "nested <che-thread://v1/inner>",
          (inner) => `[${inner.threadId}]`,
        );
        return `(${link.threadId}:${nested})`;
      },
    );
    expect(rewritten).toBe("(first:nested [inner]) and (second:nested [inner])");
  });
});
