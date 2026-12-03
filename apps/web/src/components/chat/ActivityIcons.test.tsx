import { EnvironmentId, NodeId, PlanId, ThreadId, TurnItemId } from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import type { TaskListPlan } from "../../session-logic";
import { TaskStatusIcon, WorkActivityIcon, type WorkEntryIconName } from "./ActivityIcons";
import { ThreadDetailsTasks } from "./ThreadDetailsTasks";
import { V2ItemInspector } from "./V2ItemInspector";

initializeGT({ defaultLocale: "en", locales: ["en"] });

const ALL_WORK_ICON_NAMES: ReadonlyArray<WorkEntryIconName> = [
  "bot",
  "brain",
  "browser",
  "check",
  "list-todo",
  "circle-alert",
  "computer",
  "code",
  "device",
  "eye",
  "globe",
  "hammer",
  "message-circle",
  "search",
  "square-pen",
  "terminal",
  "pull-request",
  "che-code",
  "wrench",
  "x",
  "zap",
];

describe("WorkActivityIcon", () => {
  it("renders all 21 custom 16x16 vector icons statically by default", () => {
    for (const name of ALL_WORK_ICON_NAMES) {
      const html = renderToStaticMarkup(<WorkActivityIcon name={name} className="size-4" />);
      expect(html).toContain(`data-work-activity-icon="${name}"`);
      expect(html).toContain('viewBox="0 0 16 16"');
      expect(html).not.toContain("data-icon-animated");
      expect(html).not.toContain("che-icon-anim-");
    }
  });

  it("enables compositor-only animation classes only when animated is true", () => {
    const brainHtml = renderToStaticMarkup(
      <WorkActivityIcon name="brain" className="size-4" animated />,
    );
    expect(brainHtml).toContain('data-icon-animated="true"');
    expect(brainHtml).toContain("che-icon-anim-spark");
    expect(brainHtml).toContain("che-icon-anim-pulse");

    const terminalHtml = renderToStaticMarkup(
      <WorkActivityIcon name="terminal" className="size-4" animated observeVisibility={false} />,
    );
    expect(terminalHtml).toContain('data-icon-animated="true"');
    expect(terminalHtml).toContain("che-icon-anim-blink");
  });
});

describe("TaskStatusIcon and ThreadDetailsTasks", () => {
  it("keeps completed and pending static and spins running only when active", () => {
    const completedHtml = renderToStaticMarkup(<TaskStatusIcon status="completed" animated />);
    expect(completedHtml).toContain('data-task-status-icon="completed"');
    expect(completedHtml).not.toContain("data-icon-animated");
    expect(completedHtml).not.toContain("che-icon-anim-");

    const pendingHtml = renderToStaticMarkup(<TaskStatusIcon status="pending" animated />);
    expect(pendingHtml).toContain('data-task-status-icon="pending"');
    expect(pendingHtml).not.toContain("data-icon-animated");
    expect(pendingHtml).toContain("stroke-dasharray");

    const staticRunningHtml = renderToStaticMarkup(<TaskStatusIcon status="running" />);
    expect(staticRunningHtml).toContain('data-task-status-icon="running"');
    expect(staticRunningHtml).not.toContain("data-icon-animated");
    expect(staticRunningHtml).not.toContain("che-icon-anim-spin");

    const animatedRunningHtml = renderToStaticMarkup(<TaskStatusIcon status="running" animated />);
    expect(animatedRunningHtml).toContain('data-icon-animated="true"');
    expect(animatedRunningHtml).toContain("che-icon-anim-spin");
  });

  it("uses pure theme color without extra status hues and freezes when the plan completes", () => {
    const activePlan: TaskListPlan = {
      id: PlanId.make("plan-1"),
      threadId: ThreadId.make("thread-1"),
      runId: null,
      nodeId: NodeId.make("node-1"),
      kind: "todo_list",
      status: "active",
      steps: [
        { id: "s1", text: "Completed step", status: "completed" },
        { id: "s2", text: "Running step", status: "running" },
        { id: "s3", text: "Pending step", status: "pending" },
      ],
    };

    const activeHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <ThreadDetailsTasks plan={activePlan} compact={false} />
      </GTProvider>,
    );
    expect(activeHtml).toContain('data-task-status-icon="running"');
    expect(activeHtml).toContain('data-icon-animated="true"');
    expect(activeHtml).not.toContain("text-success");

    const completedPlanHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <ThreadDetailsTasks plan={{ ...activePlan, status: "completed" }} compact={false} />
      </GTProvider>,
    );
    expect(completedPlanHtml).toContain('data-task-status-icon="running"');
    expect(completedPlanHtml).not.toContain('data-icon-animated="true"');
    expect(completedPlanHtml).not.toContain("text-success");
  });

  it("renders inline timeline todo_list steps with monochrome theme icons in V2ItemInspector", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <V2ItemInspector
          environmentId={EnvironmentId.make("env-1")}
          projectedItem={{
            position: 1,
            visibility: "local",
            sourceThreadId: ThreadId.make("thread-1"),
            sourceItemId: TurnItemId.make("todo-1"),
            item: {
              id: TurnItemId.make("todo-1"),
              planId: PlanId.make("plan-1"),
              threadId: ThreadId.make("thread-1"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "Tasks",
              startedAt: null,
              completedAt: null,
              updatedAt: DateTime.makeUnsafe("2026-12-03T00:00:00Z"),
              type: "todo_list",
              steps: [
                { id: "a", text: "Done task", status: "completed" },
                { id: "b", text: "Active task", status: "running" },
                { id: "c", text: "Queued task", status: "pending" },
              ],
            },
          }}
        />
      </GTProvider>,
    );

    expect(html).toContain("data-v2-todo-list");
    expect(html).toContain("Done task");
    expect(html).toContain("Active task");
    expect(html).toContain("Queued task");
    expect(html).toContain('data-task-status-icon="completed"');
    expect(html).toContain('data-task-status-icon="running"');
    expect(html).toContain('data-task-status-icon="pending"');
    expect(html).not.toContain('data-icon-animated="true"');
    expect(html).not.toContain("text-success");
  });
});
