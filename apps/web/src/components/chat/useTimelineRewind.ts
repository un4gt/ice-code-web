import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import type {
  EnvironmentThreadShell,
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@t3tools/client-runtime/state/shell";
import { useRef, useState } from "react";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { SessionPhase } from "../../types";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type MessageId,
  type ScopedThreadRef,
  type ThreadId,
  type RunId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readLocalApi } from "../../localApi";
import { findRevertCheckpoint } from "../../session-logic";
import { type ChatMessage } from "../../types";
import { newThreadId } from "~/lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { readNativeHandoff, threadEnvironment } from "../../state/threads";
import { waitForThreadShell } from "../../state/entities";
import {
  openEditFromHere,
  openRevertConfirm,
  type EditMode,
  type PendingEdit,
} from "./ChatOverlayHosts";
import { pendingDraftWork } from "./pendingDraftWork";
import { assetEnvironment } from "../../state/assets";
import { readEnvironmentScope } from "../../state/session";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { rewindToMessage } from "./chatViewSend";
import { makeThreadErrorSetter, isCompactCommandMessage } from "../ChatView.logic";
import { prepareEditFromHereDraft } from "./editFromHere";

interface TimelineRewindInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly serverProjection: ThreadStructure | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly timelineMessages: ReadonlyArray<ChatMessage>;
  readonly serverVisibleTurnItems: ReadonlyArray<ThreadStructureVisibleTurnItem>;
  readonly canEditFromHere: boolean;
  readonly supportsRollback: boolean;
  readonly rollbackBlocked: boolean;
  readonly canCreateWorktree: boolean;
  readonly maxFileAttachmentBytes: number | null;
  readonly phase: SessionPhase;
  readonly isSendBusy: boolean;
  readonly isRevertingCheckpoint: boolean;
  readonly supportsConversationRollback: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly activeEnvironmentUnavailableLabel: string | null;
  readonly promptRef: { current: string };
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
}

/**
 * Going back in a thread's timeline: reverting to an earlier turn (restoring that message into
 * the composer) and forking a new thread from a run.
 */
export function useTimelineRewind(input: TimelineRewindInput) {
  const {
    environmentId,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    serverProjection,
    activeThread,
    timelineMessages,
    phase,
    isSendBusy,
    isRevertingCheckpoint,
    supportsConversationRollback,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableLabel,
    promptRef,
    composerRef,
    composerDraftTarget,
    setThreadError,
  } = input;
  const navigate = useNavigate();
  const router = useRouter();
  const createAttachmentAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });

  const revertThreadCheckpoint = useOrchestrationCommand(threadEnvironment.revertCheckpoint, {
    reportFailure: false,
  });
  const forkThreadFromRun = useOrchestrationCommand(threadEnvironment.forkFromRun, {
    reportFailure: false,
  });
  const rollbackThread = useOrchestrationCommand(threadEnvironment.rollback, {
    reportFailure: false,
  });

  const setRewinding = (busy: boolean) => {
    useComposerDraftStore.setState((store) => {
      const keys = new Set(store.rewindingThreadKeys);
      if (busy) keys.add(routeThreadKey);
      else keys.delete(routeThreadKey);
      return { rewindingThreadKeys: keys };
    });
  };

  const onRevertToTurnCount = async (
    turnCount: number,
    messageId: MessageId,
    restoreFiles?: boolean,
  ) => {
    const localApi = readLocalApi();
    if (
      !localApi ||
      !activeThread ||
      readNativeHandoff(routeThreadRef) !== null ||
      isRevertingCheckpoint ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const message = timelineMessages.find((message) => message.id === messageId);
    if (!message || message.role !== "user") return;

    if (!supportsConversationRollback) {
      setThreadError(
        activeThread.id,
        m(
          msg(
            "This provider does not support reverting conversation history. Start a new thread instead.",
          ),
        ),
      );
      return;
    }
    if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
      setThreadError(
        activeThread.id,
        m(
          msg("Reconnect {environment} before reverting checkpoints.", {
            environment: activeEnvironmentUnavailableLabel,
          }),
        ),
      );
      return;
    }
    if (phase === "running" || isSendBusy) {
      setThreadError(
        activeThread.id,
        m(msg("Interrupt the current turn before reverting checkpoints.")),
      );
      return;
    }
    if (restoreFiles === undefined) {
      openRevertConfirm(routeThreadKey, { turnCount, messageId });
      return;
    }

    setRewinding(true);
    setThreadError(activeThread.id, null);
    const rewind = await rewindToMessage({
      message,
      environmentId,
      routeThreadRef,
      threadId: activeThread.id,
      turnCount,
      restoreFiles,
      // Keep the live checkpoint identity when command context refetches a bounded window.
      checkpoint: findRevertCheckpoint(serverProjection, turnCount),
      draftTarget: composerDraftTarget,
      composerHasPendingAttachments: composerRef.current?.hasPendingAttachments() === true,
      createAssetUrl: createAttachmentAssetUrl,
      revertThreadCheckpoint,
    });
    setRewinding(false);
    if (rewind.error !== null) {
      setThreadError(activeThread.id, rewind.error);
      return;
    }
    if (currentRouteThreadKeyRef.current === routeThreadKey) {
      const nextPrompt = rewind.prompt;
      promptRef.current = nextPrompt;
      composerRef.current?.resetCursorState({ prompt: nextPrompt, cursor: nextPrompt.length });
      requestAnimationFrame(() => {
        if (currentRouteThreadKeyRef.current === routeThreadKey) composerRef.current?.focusAtEnd();
      });
    }
  };
  const onRevertToTurnCountStable = useStableCallback(onRevertToTurnCount);
  const onConfirmRevert = (turnCount: number, messageId: MessageId, restoreFiles: boolean) => {
    void onRevertToTurnCount(turnCount, messageId, restoreFiles);
  };
  const onConfirmRevertStable = useStableCallback(onConfirmRevert);

  const [editing, setEditing] = useState(false);
  const preparingEdit = useRef(false);
  const editableRuns =
    input.canEditFromHere &&
    activeThread &&
    serverProjection &&
    !isSendBusy &&
    phase !== "running" &&
    phase !== "connecting"
      ? editablePromptRuns(
          activeThread.id,
          serverProjection.runs,
          input.serverVisibleTurnItems,
          input.supportsRollback,
        )
      : undefined;
  const currentPrompt = useStableCallback((pending: PendingEdit, mode: EditMode) => {
    const current = editableRuns?.get(pending.messageId);
    if (
      current?.runId !== pending.runId ||
      readNativeHandoff(routeThreadRef) !== null ||
      (mode === "worktree" && !input.canCreateWorktree) ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    if (
      mode === "rollback" &&
      (!pending.expectedLastRunId ||
        current.expectedLastRunId !== pending.expectedLastRunId ||
        input.rollbackBlocked ||
        pendingDraftWork.has(routeThreadKey) ||
        composerRef.current?.hasPendingAttachments() ||
        composerRef.current?.readSnapshot().value ||
        composerDraftHasUserContent(
          useComposerDraftStore.getState().getComposerDraft(routeThreadRef),
        ))
    )
      return;
    return timelineMessages.find(
      (message) =>
        message.id === pending.messageId &&
        message.runId === pending.runId &&
        message.role === "user" &&
        !isCompactCommandMessage(message),
    );
  });
  const onEditFromHere = useStableCallback((pending: PendingEdit) => {
    if (
      !activeThread ||
      isRevertingCheckpoint ||
      preparingEdit.current ||
      !currentPrompt(pending, "fork")
    )
      return;
    openEditFromHere(routeThreadKey, pending, async (expectedLastRunId) => {
      const result = await rollbackThread({
        environmentId,
        input: {
          type: "thread.rollback.check",
          threadId: activeThread.id,
          beforeRunId: pending.runId,
          expectedLastRunId,
        },
      });
      return result._tag === "Success" && result.value.available === true;
    });
  });
  const runTimelineAction = async (request: {
    readonly sourceThreadId: ThreadId;
    readonly runId: RunId;
    readonly mode: EditMode;
    readonly edit?: PendingEdit;
  }) => {
    const sourceLocation = router.state.resolvedLocation ?? router.state.location;
    const stillOnSource = () =>
      currentRouteThreadKeyRef.current === routeThreadKey &&
      router.latestLocation.pathname === sourceLocation.pathname;
    if (
      !activeThread ||
      activeThread.id !== request.sourceThreadId ||
      activeEnvironmentUnavailable ||
      !stillOnSource()
    )
      return;
    const { mode } = request;
    const targetThreadId = mode === "rollback" ? activeThread.id : newThreadId();
    const targetThreadRef = scopeThreadRef(environmentId, targetThreadId);
    let restoreDraft: (() => void) | undefined;
    if (request.edit) {
      const message = currentPrompt(request.edit, mode);
      if (!message) return;
      setThreadError(activeThread.id, null);
      try {
        restoreDraft = await prepareEditFromHereDraft({
          message,
          target: targetThreadRef,
          createAssetUrl: createAttachmentAssetUrl,
          maxFileAttachmentBytes: input.maxFileAttachmentBytes,
        });
      } catch (error) {
        if (stillOnSource())
          setThreadError(
            activeThread.id,
            thrownErrorMessage(error, m) ??
              m(msg("This message has an attachment that cannot be restored.")),
          );
        return;
      }
      if (!stillOnSource()) return;
      if (currentPrompt(request.edit, mode) !== message) {
        setThreadError(
          activeThread.id,
          m(msg("The thread changed. Reopen this message to try again.")),
        );
        return;
      }
    }
    if (mode === "rollback") {
      const expectedLastRunId = request.edit?.expectedLastRunId;
      if (!expectedLastRunId || !restoreDraft) return;
      const result = await rollbackThread({
        environmentId,
        input: {
          type: "thread.rollback",
          threadId: activeThread.id,
          beforeRunId: request.runId,
          expectedLastRunId,
        },
      });
      if (result._tag === "Failure") {
        if (stillOnSource() && !isAtomCommandInterrupted(result)) {
          setThreadError(
            activeThread.id,
            thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              m(msg("Failed to rewind this thread.")),
          );
        }
        return;
      }
      restoreDraft();
      if (stillOnSource()) {
        const prompt =
          useComposerDraftStore.getState().getComposerDraft(targetThreadRef)?.prompt ?? "";
        promptRef.current = prompt;
        composerRef.current?.resetCursorState({ prompt, cursor: prompt.length });
        requestAnimationFrame(() => {
          if (stillOnSource()) composerRef.current?.focusAtEnd();
        });
      }
      return;
    }
    const result = await forkThreadFromRun({
      environmentId,
      input: {
        sourceThreadId: request.sourceThreadId,
        targetThreadId,
        runId: request.runId,
        ...(request.edit ? { beforeRun: true } : {}),
        title: `${activeThread.title} fork`,
        ...(mode === "worktree"
          ? { workspaceStrategy: { type: "worktree" as const, baseRef: "HEAD" } }
          : {}),
      },
    });
    if (result._tag === "Failure") {
      if (stillOnSource() && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThread.id,
          thrownErrorMessage(error, m) ?? m(msg("Failed to fork this response.")),
        );
      }
      return;
    }
    restoreDraft?.();
    if (!stillOnSource()) return;
    const targetThreadReady = await waitForThreadShell(targetThreadRef);
    if (!stillOnSource()) return;
    if (!targetThreadReady) {
      setThreadError(
        activeThread.id,
        m(
          msg(
            "The fork was created, but its thread data did not reach this client. Reconnect and try opening it from the sidebar.",
          ),
        ),
      );
      return;
    }
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetThreadRef),
    });
  };
  const onForkFromRunStable = useStableCallback(
    (request: { sourceThreadId: ThreadId; runId: RunId; worktree?: boolean }) =>
      runTimelineAction({ ...request, mode: request.worktree ? "worktree" : "fork" }),
  );
  const onConfirmEdit = (pending: PendingEdit, mode: EditMode) => {
    if (
      !activeThread ||
      preparingEdit.current ||
      isRevertingCheckpoint ||
      !currentPrompt(pending, mode)
    )
      return;
    preparingEdit.current = true;
    setEditing(true);
    if (mode === "rollback") setRewinding(true);
    void runTimelineAction({
      sourceThreadId: activeThread.id,
      runId: pending.runId,
      mode,
      edit: pending,
    }).finally(() => {
      if (mode === "rollback") setRewinding(false);
      preparingEdit.current = false;
      setEditing(false);
    });
  };
  const onRevertTimelineTurn = (targetTurnCount: number, messageId: MessageId) => {
    void onRevertToTurnCountStable(targetTurnCount, messageId);
  };
  const onRevertTimelineTurnStable = useStableCallback(onRevertTimelineTurn);
  return {
    editableRuns: editing || isRevertingCheckpoint ? undefined : editableRuns,
    onEditFromHere,
    onConfirmEdit,
    onConfirmRevertStable,
    onForkFromRunStable,
    onRevertTimelineTurnStable,
  };
}

function editablePromptRuns(
  threadId: ThreadId,
  runs: ThreadStructure["runs"],
  rows: ReadonlyArray<ThreadStructureVisibleTurnItem>,
  supportsRollback: boolean,
) {
  const prompts = new Map<MessageId, PendingEdit>();
  const lastRunId = runs.at(-1)?.id;
  for (const run of runs) {
    if (
      run.status === "running" ||
      run.status === "waiting" ||
      run.status === "starting" ||
      run.status === "preparing"
    )
      return;
    if (
      run.threadId === threadId &&
      run.iceEditablePrompt !== false &&
      (run.status === "completed" ||
        run.status === "interrupted" ||
        run.status === "failed" ||
        (run.status === "cancelled" && run.iceEditablePrompt === true))
    ) {
      prompts.set(run.userMessageId, {
        messageId: run.userMessageId,
        runId: run.id,
        ...(supportsRollback && run.iceCanRollback === true && lastRunId
          ? { expectedLastRunId: lastRunId }
          : {}),
      });
    }
  }
  const editable = new Map<MessageId, PendingEdit>();
  for (const { item, visibility, sourceThreadId } of rows) {
    if (
      visibility === "local" &&
      sourceThreadId === threadId &&
      item.type === "user_message" &&
      item.inputIntent === "turn_start" &&
      item.createdBy === "user" &&
      item.creationSource !== "server" &&
      item.status === "completed" &&
      item.runId &&
      (item.attachments.length > 0 ||
        (item.text.trim() !== "" && item.text.trim().toLowerCase() !== "/compact"))
    ) {
      const prompt = prompts.get(item.messageId);
      if (prompt?.runId === item.runId) editable.set(item.messageId, prompt);
    }
  }
  return editable;
}
