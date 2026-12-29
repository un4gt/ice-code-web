import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";

type Batch = Extract<OrchestrationV2ThreadStreamItem, { kind: "delta" }>;
type Append = Extract<Batch["changes"][number], { textDelta: string }>;

// A bounded Ice preview cannot safely become the draft for an edit or rollback.
export function protectTruncatedPrompts(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const clipped = projection.messages.filter(
    (message) => message.iceTruncated && message.role === "user",
  );
  if (clipped.length === 0) return projection;
  const ids = new Set(clipped.map((message) => message.id));
  return {
    ...projection,
    runs: projection.runs.map((run) =>
      ids.has(run.userMessageId)
        ? { ...run, iceEditablePrompt: false, iceCanRollback: false }
        : run,
    ),
  };
}

function upsert<T extends { readonly id: string }>(rows: readonly T[], row: T): readonly T[] {
  const index = rows.findLastIndex((prior) => prior.id === row.id);
  return index < 0 ? [...rows, row] : rows.with(index, row);
}

function appendText(item: OrchestrationV2TurnItem, change: Append): OrchestrationV2TurnItem {
  if (item.threadId !== change.threadId || item.runId !== change.runId) {
    throw new Error("Mismatched text target");
  }
  const { updatedAt, streaming, textDelta } = change;
  if (change.type === "message.text-appended") {
    if (item.type !== "assistant_message" || item.messageId !== change.messageId) {
      throw new Error("Mismatched message");
    }
    return { ...item, text: item.text + textDelta, updatedAt, streaming };
  }
  const { status } = change;
  if (change.field === "text" && item.type === "reasoning") {
    return { ...item, text: item.text + textDelta, updatedAt, status, streaming };
  }
  if (
    change.field === "output" &&
    (item.type === "command_execution" || item.type === "dynamic_tool")
  ) {
    if (item.output != null && typeof item.output !== "string") throw new Error("Invalid output");
    return { ...item, output: (item.output ?? "") + textDelta, updatedAt, status };
  }
  if (change.field === "iceDetail" && item.type === "file_change") {
    return { ...item, iceDetail: (item.iceDetail ?? "") + textDelta, updatedAt, status };
  }
  throw new Error("Unsupported text target");
}

// Changes are applied against private copies. Publish the cursor only after the entire batch validates.
export function applyThreadDelta(
  current: OrchestrationV2ThreadProjection,
  cursor: {
    epoch?: string | undefined;
    sequence: number;
    revisions?: ReadonlyMap<string, number> | undefined;
  },
  batch: Batch,
) {
  if (
    batch.epoch !== cursor.epoch ||
    current.thread.id !== batch.threadId ||
    batch.prevSequence !== cursor.sequence ||
    batch.sequence <= cursor.sequence
  ) {
    throw new Error("Missing thread delta");
  }
  const revisions = new Map(cursor.revisions);
  const next = { ...current };
  let orderChanged = false;
  for (const change of batch.changes) {
    if (
      ("sourceThreadId" in change && change.sourceThreadId !== batch.threadId) ||
      ("payload" in change &&
        "threadId" in change.payload &&
        change.payload.threadId !== batch.threadId)
    ) {
      throw new Error("Mismatched thread delta target");
    }
    switch (change.type) {
      case "thread.metadata-updated":
        if (change.payload.id !== current.thread.id) throw new Error("Mismatched thread");
        next.thread = change.payload;
        next.updatedAt = change.payload.updatedAt;
        break;
      case "run.created":
      case "run.updated":
        next.runs = upsert(next.runs, change.payload);
        break;
      case "run.removed":
        next.runs = next.runs.filter((row) => row.id !== change.runId);
        break;
      case "message.updated":
        next.messages = upsert(next.messages, change.payload);
        revisions.delete(`message:${change.payload.id}`);
        break;
      case "message.removed":
        next.messages = next.messages.filter((row) => row.id !== change.messageId);
        revisions.delete(`message:${change.messageId}`);
        break;
      case "runtime-request.updated":
        next.runtimeRequests = upsert(next.runtimeRequests, change.payload);
        break;
      case "runtime-request.removed":
        next.runtimeRequests = next.runtimeRequests.filter((row) => row.id !== change.requestId);
        break;
      case "subagent.updated":
        next.subagents = upsert(next.subagents, change.payload);
        break;
      case "ice-subagents.updated":
        next.iceSubagents = change.payload;
        break;
      case "provider-thread.updated":
        next.providerThreads = upsert(next.providerThreads, change.payload);
        break;
      case "provider-session.updated":
        next.providerSessions = upsert(next.providerSessions, change.payload);
        break;
      case "turn-item.removed":
      case "turn-item.updated": {
        const id = change.type === "turn-item.updated" ? change.payload.id : change.itemId;
        revisions.delete(id);
        next.visibleTurnItems = next.visibleTurnItems.filter(
          (row) => row.sourceItemId !== id || row.sourceThreadId !== change.sourceThreadId,
        );
        if (change.type === "turn-item.removed") {
          next.turnItems = next.turnItems.filter((row) => row.id !== id);
        } else {
          next.turnItems = upsert(next.turnItems, change.payload);
          if (change.visible) {
            next.visibleTurnItems = [
              ...next.visibleTurnItems,
              {
                item: change.payload,
                sourceThreadId: change.sourceThreadId,
                sourceItemId: id,
                visibility: "local",
                position: change.position,
              },
            ];
          }
        }
        orderChanged = true;
        break;
      }
      case "message.text-appended":
      case "turn-item.text-appended": {
        const { itemId, updatedAt, revision, baseRevision } = change;
        if (
          change.threadId !== batch.threadId ||
          baseRevision !== (revisions.get(itemId) ?? 0) ||
          revision !== baseRevision + 1
        )
          throw new Error("Invalid text revision");
        const index = next.turnItems.findLastIndex((row) => row.id === itemId);
        const prior = next.turnItems[index];
        if (!prior) throw new Error("Missing turn item");
        const item = appendText(prior, change);
        next.turnItems = next.turnItems.with(index, item);
        const visible = next.visibleTurnItems.findLastIndex(
          (row) => row.sourceItemId === itemId && row.sourceThreadId === batch.threadId,
        );
        if (visible >= 0) {
          next.visibleTurnItems = next.visibleTurnItems.with(visible, {
            ...next.visibleTurnItems[visible]!,
            item,
          });
        }
        if (change.type === "message.text-appended") {
          const i = next.messages.findLastIndex((row) => row.id === change.messageId);
          const message = next.messages[i];
          if (
            !message ||
            message.role !== "assistant" ||
            message.threadId !== batch.threadId ||
            message.runId !== change.runId
          )
            throw new Error("Missing assistant message");
          next.messages = next.messages.with(i, {
            ...message,
            updatedAt,
            streaming: change.streaming,
            text: message.text + change.textDelta,
          });
        }
        revisions.set(itemId, revision);
        next.updatedAt = updatedAt;
        next.thread = { ...next.thread, updatedAt };
        break;
      }
    }
  }
  if (orderChanged) {
    next.turnItems = next.turnItems.toSorted((a, b) => a.ordinal - b.ordinal);
    next.visibleTurnItems = next.visibleTurnItems.toSorted((a, b) => a.position - b.position);
  }
  const projection =
    next.runs !== current.runs || batch.changes.some((change) => change.type === "message.updated")
      ? protectTruncatedPrompts(next)
      : next;
  return { projection, revisions, sequence: batch.sequence };
}
