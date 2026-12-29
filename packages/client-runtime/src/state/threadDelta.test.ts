import {
  MessageId,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  RunId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { v2MessageRow, v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  applyThreadHistoryPage,
  applyThreadStreamItem,
  initialThreadStreamState,
} from "./threadStream.ts";

const decode = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));
const decodeHistory = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const row = v2MessageRow("hello", 0);
const runId = RunId.make("run-1");
const messageId = MessageId.make("msg-1");
const itemId = TurnItemId.make("message:msg-1");
if (row.item.type !== "user_message") throw new Error("Expected user fixture");
const item: OrchestrationV2TurnItem = {
  ...row.item,
  type: "assistant_message",
  id: itemId,
  runId,
  messageId,
  text: "hello",
  streaming: true,
};
const current = applyThreadStreamItem(initialThreadStreamState, {
  kind: "snapshot",
  epoch: "host",
  snapshotSequence: 100,
  projection: {
    ...v2Projection,
    turnItems: [item],
    visibleTurnItems: [{ ...row, sourceItemId: itemId, item }],
    messages: [
      {
        id: messageId,
        threadId: v2ThreadId,
        runId,
        nodeId: null,
        role: "assistant",
        text: "hello",
        streaming: true,
        attachments: [],
        createdAt: v2Now,
        updatedAt: v2Now,
        createdBy: "agent",
        creationSource: "provider",
      },
    ],
  },
});
const append = {
  type: "message.text-appended",
  threadId: v2ThreadId,
  runId,
  messageId,
  itemId,
  baseRevision: 0,
  revision: 1,
  textDelta: "世界",
  updatedAt: "2026-06-21T00:00:00Z",
  streaming: true,
};
const batch = {
  kind: "delta",
  threadId: v2ThreadId,
  epoch: "host",
  prevSequence: 100,
  sequence: 108,
  changes: [append],
};

it("decodes an append exactly once across message, item and visible row", () => {
  const next = applyThreadStreamItem(current, decode(batch));
  expect(next.sequence).toBe(108);
  expect(next.projection?.messages[0]?.text).toBe("hello世界");
  expect(next.projection?.turnItems[0]).toMatchObject({ text: "hello世界" });
  expect(next.projection?.visibleTurnItems[0]?.item).toBe(next.projection?.turnItems[0]);
  expect(applyThreadStreamItem(next, decode(batch))).toBe(next);
  const reset = applyThreadStreamItem(next, {
    kind: "snapshot",
    epoch: "new-host",
    snapshotSequence: 3,
    projection: current.projection!,
  });
  const resumed = applyThreadStreamItem(
    reset,
    decode({ ...batch, epoch: "new-host", prevSequence: 3, sequence: 5 }),
  );
  expect(resumed.projection?.messages[0]?.text).toBe("hello世界");
  const removed = applyThreadStreamItem(
    next,
    decode({
      ...batch,
      prevSequence: 108,
      sequence: 111,
      changes: [
        { type: "message.removed", messageId },
        { type: "turn-item.removed", itemId, sourceThreadId: v2ThreadId },
      ],
    }),
  );
  expect(removed.projection).toMatchObject({ messages: [], turnItems: [], visibleTurnItems: [] });
});

it("rejects gaps, foreign epochs and invalid partial batches without mutating the baseline", () => {
  for (const update of [
    { epoch: "other" },
    { prevSequence: 104 },
    { changes: [append, append] },
    { changes: [append, { type: "turn-item.removed", sourceThreadId: "other", itemId }] },
    {
      changes: [
        append,
        {
          type: "message.updated",
          payload: {
            ...current.projection!.messages[0],
            threadId: "other",
            createdAt: append.updatedAt,
            updatedAt: append.updatedAt,
          },
        },
      ],
    },
  ]) {
    expect(() => applyThreadStreamItem(current, decode({ ...batch, ...update }))).toThrow();
  }
  expect(current.projection?.messages[0]?.text).toBe("hello");
  expect(current.sequence).toBe(100);
});

it.each([
  [{ type: "reasoning", streaming: true }, "text"],
  [{ type: "command_execution", input: "pwd" }, "output"],
  [{ type: "dynamic_tool", toolName: "read", input: null }, "output"],
  [{ type: "file_change", fileName: "file.ts" }, "iceDetail"],
] as const)("resets revisions on replacement and appends %j to %s", (activity, field) => {
  const replace = {
    type: "turn-item.updated",
    sourceThreadId: v2ThreadId,
    position: 1,
    visible: true,
    payload: wire({ ...item, ...activity, ordinal: 1, id: "activity", [field]: "prefix" }),
  };
  const delta = {
    ...append,
    type: "turn-item.text-appended",
    itemId: "activity",
    field,
    status: "running",
  };
  const first = applyThreadStreamItem(
    current,
    decode({
      ...batch,
      changes: [replace, delta, { ...delta, baseRevision: 1, revision: 2 }],
    }),
  );
  expect(first.projection?.visibleTurnItems[1]?.item).toMatchObject({ [field]: "prefix世界世界" });
  const second = applyThreadStreamItem(
    first,
    decode({
      ...batch,
      prevSequence: 108,
      sequence: 110,
      changes: [{ ...replace, visible: false }, delta],
    }),
  );
  expect(second.projection?.visibleTurnItems).toHaveLength(1);
  expect(second.projection?.turnItems[1]).toMatchObject({ [field]: "prefix世界" });
});

it("merges overlapping Ice history before live records and retains absolute positions for deltas", () => {
  const prior = { ...v2MessageRow("prior", 80), position: 80 };
  const middle = { ...item, ordinal: 81 };
  const last = { ...v2MessageRow("last", 82), position: 82 };
  const run = {
    id: runId,
    threadId: v2ThreadId,
    ordinal: 42,
    providerInstanceId: "codex",
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: "prompt",
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: v2Now,
    startedAt: v2Now,
    completedAt: v2Now,
    checkpointId: null,
    contextHandoffId: null,
  };
  const snapshot = applyThreadStreamItem(
    initialThreadStreamState,
    decode(
      wire({
        kind: "snapshot",
        epoch: "host",
        snapshotSequence: 100,
        hasMoreHistory: true,
        historyCursor: "before",
        latestLocalTurnOrdinal: 82,
        turnItemsOmitLocalVisible: true,
        projection: {
          ...current.projection,
          runs: [run],
          turnItems: [],
          visibleTurnItems: [{ ...row, position: 81, sourceItemId: itemId, item: middle }, last],
        },
      }),
    ),
  );
  const page = decodeHistory(
    wire({
      snapshotSequence: 99,
      hasMoreHistory: true,
      nextCursor: "earlier",
      items: [prior],
      runs: [
        {
          ...run,
          id: "prior-run",
          ordinal: 41,
          userMessageId: "prior-message",
          iceEditablePrompt: true,
        },
        { ...run, status: "running" },
      ],
      messages: [
        {
          ...current.projection!.messages[0],
          id: "prior-message",
          runId: "prior-run",
          role: "user",
          iceTruncated: true,
        },
        { ...current.projection!.messages[0], text: "stale" },
      ],
    }),
  );
  const expanded = applyThreadHistoryPage(snapshot, "before", page);
  expect(expanded.projection?.runs.map((r) => [r.ordinal, r.status])).toEqual([
    [41, "completed"],
    [42, "completed"],
  ]);
  expect(expanded.projection?.messages.map((m) => m.id)).toEqual(["prior-message", messageId]);
  expect(expanded.projection?.messages.at(-1)?.text).toBe("hello");
  expect(expanded.projection?.runs[0]?.iceEditablePrompt).toBe(false);
  expect(expanded.projection?.turnItems.map((i) => i.ordinal)).toEqual([80, 81, 82]);
  const next = applyThreadStreamItem(
    expanded,
    decode({
      ...batch,
      changes: [
        {
          type: "turn-item.updated",
          sourceThreadId: v2ThreadId,
          visible: true,
          position: 81,
          payload: wire({ ...middle, streaming: false }),
        },
      ],
    }),
  );
  expect(next.projection?.visibleTurnItems.map((r) => r.position)).toEqual([80, 81, 82]);
  expect(next.historyCursor).toBe("earlier");
  expect(applyThreadHistoryPage(next, "before", page)).toBe(next);
});
