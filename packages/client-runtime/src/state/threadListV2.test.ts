import { EnvironmentId, ProviderInstanceId } from "@cheche/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  getThreadListV2OrderedSection,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

describe("buildThreadListV2Items", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      pinned!.id,
      active!.id,
      "v2-working-shelf",
      working!.id,
      "v2-settled-shelf",
      settledOpen!.id,
    ]);
  });

  it("places unpinned members of pinned groups in pinned section ordering and leaves them unpinned in search", () => {
    const group = { id: "g-pin", name: "Pinned Group" };
    const pinnedLead = {
      ...pinned!,
      title: "Alpha pinned",
      pinnedAt: "2026-06-01T00:00:00.000Z",
      pinOrderKey: "m",
      group,
    };
    const unpinnedMember = {
      ...active!,
      title: "Alpha unpinned member",
      pinnedAt: null,
      pinOrderKey: null,
      group,
    };
    const soloActive = { ...working!, title: "Alpha solo", pinnedAt: null, group: null };
    const threads = [pinnedLead, unpinnedMember, soloActive];

    expect(
      getThreadListV2OrderedSection({ threads, section: "pinned", now: NOW }).map((t) => t.id),
    ).toEqual([pinnedLead.id, unpinnedMember.id]);
    expect(
      getThreadListV2OrderedSection({ threads, section: "active", now: NOW }).map((t) => t.id),
    ).toEqual([soloActive.id]);

    const search = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "Alpha",
      now: NOW,
    });
    const pinnedFlagById = new Map(search.items.map((item) => [item.thread.id, item.pinned]));
    expect(pinnedFlagById.get(pinnedLead.id)).toBe(true);
    expect(pinnedFlagById.get(unpinnedMember.id)).toBe(false);
    expect(pinnedFlagById.get(soloActive.id)).toBe(false);
  });
});
