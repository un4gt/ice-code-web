import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it("offers migration independently from Markdown to an authorized operator only", () => {
    for (const canOperate of [true, false]) {
      const items = buildThreadActionMenuItems({ ...baseState, canOperate, canMigrate: true });
      expect(items.some((item) => item.id === "migrate-thread")).toBe(canOperate);
    }
  });
  it("keeps Markdown available with read access alone and hides native exports without a verified head", () => {
    const menu = (canOperate: boolean, canExportMarkdown: boolean, canExportCodexCopy: boolean) =>
      buildThreadActionMenuItems({
        ...baseState,
        canOperate,
        canExportMarkdown,
        canExportCodexCopy,
      }).filter((item) => item.id.startsWith("export-"));
    expect(menu(true, false, false)).toEqual([]);
    expect(menu(false, true, true)).toEqual([expect.objectContaining({ id: "export-markdown" })]);
    expect(menu(false, true, false)[0]?.disabled).not.toBe(true);
    expect(menu(true, true, false).map((item) => item.id)).toEqual(["export-markdown"]);
    expect(menu(true, true, true).map((item) => item.id)).toEqual([
      "export-markdown",
      "export-codex-copy",
    ]);
  });
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });
});
