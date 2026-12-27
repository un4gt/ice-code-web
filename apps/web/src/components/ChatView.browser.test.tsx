import { createMemoryHistory } from "@tanstack/react-router";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  ChatAttachmentId,
  ComposerContextId,
  EnvironmentId,
  IssueTrackerKind,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type IssueDetail,
  type IssueRef,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import "~/components/DiffPanel";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "~/diffPanelStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { environmentContextRecord } from "~/lib/composerContextRecords";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { usePromptStashStore } from "~/promptStashStore";
import { buildDiffReviewComment, buildFileReviewComment } from "~/reviewCommentContext";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell } from "~/state/entities";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerAssetUrls,
  answerRpc,
  assistantItem,
  dispatchedCommands,
  emitThreadEvent,
  emitThreadShell,
  emitVcsStatus,
  hasPendingAssetUrl,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  threadWithQuestion,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const response = vi
    .spyOn(XMLHttpRequest.prototype, "responseText", "get")
    .mockReturnValue(JSON.stringify({ id: "upload-1" }));
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      response.mockRestore();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

async function renderActiveThread(thread: FakeThread) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  return render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
}

it("stops the displayed run even when a later projection has a replacement", async () => {
  const thread = threadWithHistory("stop-target", 1);
  const run = { ...thread.runs[0]!, status: "running" as const, completedAt: null };
  using _environment = installFakeEnvironment([{ ...thread, runs: [run] }], {
    acceptCommands: true,
  });
  using _projection = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: [{ ...run, id: RunId.make("replacement") }] }),
  );
  await using screen = await renderActiveThread(thread);
  await screen.getByRole("button", { name: "Stop generation" }).click();
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().filter(
        (command) => command.type === "run.interrupt" || command.type === "thread.stop",
      ),
    ).toEqual([
      expect.objectContaining({
        type: "run.interrupt",
        threadId: thread.id,
        runId: run.id,
        holdQueue: true,
      }),
    ]),
  );
});

it.each([
  { status: "running", supportsFeedback: false, preference: undefined },
  { status: "running", supportsFeedback: true, preference: undefined },
  { status: "waiting", supportsFeedback: false, preference: undefined },
  { status: "waiting", supportsFeedback: true, preference: undefined },
  { status: "running", supportsFeedback: false, preference: "restart" },
  { status: "running", supportsFeedback: false, preference: "queue" },
] as const)(
  "a follow-up leaves approvals pending ($status, feedback $supportsFeedback, preference $preference)",
  async ({ status, supportsFeedback, preference }) => {
    const thread = threadWithQuestion(
      `approval-${status}-${supportsFeedback}-${preference}`,
      "Permission",
    );
    const request = thread.runtimeRequests![0]!;
    const item = thread.items.at(-1);
    if (item?.type !== "user_input_request") throw new Error("Expected a pending request");
    const approval = {
      ...item,
      type: "approval_request" as const,
      status: "waiting" as const,
      requestId: request.id,
      requestKind: "command" as const,
      prompt: "review changes",
    };
    using _environment = installFakeEnvironment(
      [
        {
          ...thread,
          runs: [{ ...thread.runs[0]!, status, completedAt: null }],
          items: [...thread.items.slice(0, -1), approval],
          runtimeRequests: [
            {
              ...request,
              kind: "command",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("session"),
                supportsFeedback,
              },
            },
          ],
        },
      ],
      {
        acceptCommands: true,
        settings: preference
          ? {
              providerModelPreferences: {
                [thread.runs[0]!.providerInstanceId]: {
                  followUp: preference,
                  hiddenModels: [],
                  modelOrder: [],
                },
              },
            }
          : {},
      },
    );
    await using screen = await renderActiveThread(thread);
    const group = screen.getByRole("group", { name: "Command approval" });
    await expect.element(group).toBeVisible();
    await expect
      .element(screen.getByText(/Send (feedback to decline|a message to decline)/))
      .not.toBeInTheDocument();
    await screen.getByRole("textbox", { name: `Message ${thread.title}`, exact: true }).click();
    await insertText("Please check the tests");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([
        expect.objectContaining({
          type: "message.dispatch",
          text: "Please check the tests",
          ...(preference
            ? { dispatchMode: { type: "queue_after_active" } }
            : { dispatchMode: { type: "start_immediately" }, deliveryIntent: "steer" }),
        }),
      ]),
    );
    expect(dispatchedCommands()).not.toContainEqual(
      expect.objectContaining({ deliveryIntent: "restart" }),
    );
    await expect.element(group).toBeVisible();
    await group.getByRole("button", { name: "Decline" }).click();
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().filter((command) => command.type === "runtime-request.respond"),
      ).toEqual([expect.objectContaining({ requestId: request.id, decision: "decline" })]),
    );
  },
);

it("edits the latest queued draft with Alt+Up and removes only the chosen message", async () => {
  const thread = threadWithHistory("queue-edit", 3);
  const [active, first, last] = thread.runs;
  const queued = [first!, last!].map((run) => ({
    ...run,
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  }));
  const context = {
    version: 1,
    records: [
      {
        version: 1,
        kind: "terminal",
        contextId: ComposerContextId.make("terminal_c3"),
        label: "Terminal 1 lines 12-13",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 12,
        lineEnd: 13,
        text: "cargo test\n2 passed",
      },
    ],
  } as const;
  const reference = "[Terminal 1 lines 12-13](t3-context://v1/terminal/terminal_c3)";
  const messages = queued.map((run) => ({
    id: run.userMessageId,
    threadId: thread.id,
    runId: run.id,
    nodeId: null,
    streaming: false,
    role: "user" as const,
    text: `${reference} queued ${run.id}`,
    context,
    attachments: [],
    createdBy: "user" as const,
    creationSource: "web" as const,
    createdAt: run.requestedAt,
    updatedAt: run.requestedAt,
  }));
  using _environment = installFakeEnvironment(
    [
      {
        ...thread,
        items: thread.items.slice(0, 2),
        runs: [{ ...active!, status: "running", completedAt: null }, ...queued],
        messages,
      },
    ],
    { acceptCommands: true, keybindings: [], maxUploadBytes: 16 * 1024 * 1024 },
  );
  await using screen = await renderActiveThread(thread);
  using _uploads = acceptAttachmentUploads();
  const editor = screen.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await expect.element(screen.getByRole("button", { name: "Edit queued message" })).toHaveLength(2);
  await editor.click();
  await insertText("original draft");
  const target = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File(["draft"], "original.pdf", { type: "application/pdf" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  const readFile = () => useComposerDraftStore.getState().getComposerDraft(target)?.files[0];
  await vi.waitFor(() =>
    expect(readFile()).toMatchObject({ name: "original.pdf", uploadedAttachmentId: "upload-1" }),
  );
  const file = readFile()?.file;
  expect(file).toBeInstanceOf(File);
  await userEvent.keyboard("{Control>}{Home}{/Control}");
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  await expect.element(editor).toHaveTextContent(`Terminal 1 lines 12-13 queued ${last!.id}`);
  expect(readFile()?.file).toBe(file);
  await userEvent.keyboard("{End}");
  await insertText(" revised");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(editor.element().textContent).toMatch(/^original draft\s*original\.pdf/),
  );
  await screen.getByRole("button", { name: "Remove queued message" }).first().click();
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().filter(
        (command) => command.type.startsWith("queued-run.") || command.type === "message.dispatch",
      ),
    ).toEqual([
      expect.objectContaining({
        type: "queued-run.edit",
        runId: last!.id,
        text: `${reference} queued ${last!.id} revised`,
        context,
        attachments: [],
      }),
      expect.objectContaining({ type: "queued-run.cancel", runId: first!.id }),
    ]),
  );
  expect(editor.element().textContent).toMatch(/^original draft\s*original\.pdf/);
  expect(readFile()?.file).toBe(file);
  expect(readFile()?.uploadedAttachmentId).toBe("upload-1");
});

it("opens a linked Linear issue from an inactive thread's sidebar badge", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const first = threadWithHistory("issue-first", 1);
  const linked = threadWithHistory("issue-linked", 1);
  const issueRef = {
    projectId: PROJECT_ID,
    tracker: IssueTrackerKind.make("linear"),
    host: "linear.app",
    scope: "WEB",
    key: "WEB-123",
  } satisfies IssueRef;
  const issue: ThreadIssueLink = {
    ...issueRef,
    url: "https://linear.app/example/issue/WEB-123/add-keyboard-support",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00.000Z",
    displayKey: issueRef.key,
    title: "Add keyboard support",
  };
  const completed = {
    ...issue,
    key: "WEB-124",
    displayKey: "WEB-124",
    url: "https://linear.app/example/issue/WEB-124/keep-tabs-visible",
    title: "Keep tabs visible",
  };
  const grouped = threadWithHistory("issue-grouped", 1);
  using _environment = installFakeEnvironment([
    first,
    { ...linked, issues: [issue] },
    { ...grouped, issues: [completed, issue] },
  ]);
  const liveTitle = "Add keyboard shortcuts to the sidebar";
  using _detail = answerRpc(WS_METHODS.issuesDetail, (input: IssueRef) => {
    const isCompleted = input.key === completed.key;
    expect(input).toEqual({ ...issueRef, key: isCompleted ? completed.key : issue.key });
    return Effect.succeed({
      ...(isCompleted ? completed : issue),
      title: isCompleted ? completed.title : liveTitle,
      author: { login: "sam", name: null, avatarUrl: null },
      state: isCompleted
        ? { category: "closed", closeReason: "completed", name: "Done" }
        : { category: "open", name: "Open" },
      createdAt: issue.linkedAt,
      updatedAt: issue.linkedAt,
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 3,
      projectTitle: "render",
      writable: false,
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        labels: false,
        assignees: false,
        reactions: false,
        templates: false,
        linkedPullRequests: false,
        events: false,
        search: false,
      },
      viewerPermissions: {
        setState: false,
        comment: false,
        edit: false,
        labels: false,
        assignees: false,
      },
      states: [],
      viewer: null,
      body: "",
      comments: [],
      commentsCursor: null,
      events: [],
      linkedPullRequests: [],
    } satisfies IssueDetail);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const badge = page.getByRole("button", {
    name: `Issue ${issue.displayKey}: ${issue.title}, Open`,
  });
  await expect.element(badge).toBeVisible();
  expect(badge.element().querySelector("svg")).toHaveClass(/text-emerald-600/);
  const groupedBadge = page.getByRole("button", { name: "2 linked issues" });
  await vi.waitFor(() =>
    expect(groupedBadge.element().querySelector("svg")).toHaveClass(/text-emerald-600/),
  );
  await userEvent.hover(badge);
  const issueName = `Issue ${issue.displayKey}: ${liveTitle}`;
  const previewLink = page.getByRole("link", { name: issueName });
  await userEvent.hover(previewLink.getByText("sam", { exact: true }));
  await expect.element(previewLink).toBeVisible();
  const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  await act(() => previewLink.element().dispatchEvent(contextMenu));
  expect(contextMenu.defaultPrevented).toBe(false);
  await userEvent.click(badge);
  const issueRow = page
    .getByRole("region", { name: "Linked issues" })
    .getByRole("link", { name: issueName });
  await expect.element(issueRow.getByRole("img", { name: "Open" })).toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "3 comments" })).toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "Linear" })).toBeVisible();
  await expect.element(issueRow.getByText(issue.scope, { exact: true })).toBeVisible();
  await userEvent.click(issueRow);
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${linked.id}`);
  await expect.element(page.getByRole("heading", { name: liveTitle })).toBeVisible();
  await act(() => useRightPanelStore.getState().close(scopeThreadRef(ENVIRONMENT_ID, linked.id)));
  await expect
    .element(
      page.getByRole("region", { name: "Thread details" }).getByRole("link", {
        name: issueName,
        exact: true,
      }),
    )
    .toBeVisible();
});

it("sends a restored citation, two line comments and a terminal snapshot together", async () => {
  const history = threadWithHistory("quotes", 1);
  const thread = {
    ...history,
    items: history.items.map((item) => ({ ...item, id: TurnItemId.make(`message:${item.id}`) })),
  };
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const target = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  const drafts = useComposerDraftStore.getState();
  const diff = buildDiffReviewComment({
    id: "b2",
    sectionId: "unstaged",
    sectionTitle: "Uncommitted",
    filePath: "src/api.ts",
    fileDiff: parsePatchFiles(
      "diff --git a/src/api.ts b/src/api.ts\n--- a/src/api.ts\n+++ b/src/api.ts\n@@ -7,0 +8,2 @@\n+const n = 1;\n+return n;\n",
    )[0]!.files[0]!,
    range: { start: 8, end: 9, side: "additions" },
    text: "这两行需要测试",
  });
  if (!diff) throw new Error("Expected a selected hunk");
  drafts.addReviewComment(
    target,
    buildFileReviewComment({
      id: "a1",
      filePath: "src/main.rs",
      startLine: 3,
      endLine: 4,
      contents: "fn run() {\n\nlet a = read()?;\ncheck(a)?;\n}",
      text: "这里能否改成返回错误？",
    }),
  );
  drafts.addReviewComment(target, diff);
  drafts.addTerminalContexts(target, [
    {
      id: "c3",
      threadId: thread.id,
      terminalId: "default",
      terminalLabel: "Terminal 1",
      lineStart: 12,
      lineEnd: 13,
      text: "cargo test\n2 passed",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ]);
  await using screen = await renderActiveThread(thread);
  const source = screen.getByText("Answer 0 for quotes.", { exact: true });
  await expect.element(source).toBeVisible();
  await source.click();
  const text = source.element().firstChild!;
  window.getSelection()!.setBaseAndExtent(text, 0, text, 8);
  await page.getByRole("button", { name: "Cite selection in composer" }).click();
  await page.getByLabelText("Comment on selected text").fill("请核对来源");
  const shortcut = () => userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await shortcut();
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));
  const stashed = usePromptStashStore.getState().entries[0]!;
  expect(collectAssistantCitations(stashed.prompt)[0]?.citation.comment).toBe("请核对来源");
  expect(drafts.getComposerDraft(target)?.reviewComments ?? []).toEqual([]);
  await shortcut();
  await vi.waitFor(() => expect(drafts.getComposerDraft(target)?.reviewComments).toHaveLength(2));
  const link = screen.getByRole("link", { name: /View cited assistant text/ });
  await expect.element(link).toBeVisible();
  expect(link.element().getAttribute("href")).toContain(
    `/${ENVIRONMENT_ID}/${thread.id}#assistant-citation=`,
  );
  await link.click();
  await vi.waitFor(() => {
    expect(
      Array.from(CSS.highlights.values()).flatMap((highlight) => Array.from(highlight, String)),
    ).toContain("Answer 0");
  });
  await screen.getByTestId("composer-editor").click();
  await userEvent.keyboard("{Enter}");
  const sends = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  await vi.waitFor(() => expect(sends()).toHaveLength(1));
  const sent = sends()[0]!;
  expect(collectAssistantCitations(sent.text).map(({ citation }) => citation)).toMatchObject([
    {
      environmentId: ENVIRONMENT_ID,
      threadId: thread.id,
      messageId: "quotes-assistant-0",
      text: "Answer 0",
      comment: "请核对来源",
    },
  ]);
  expect(sent.context?.records).toMatchObject([
    {
      kind: "terminal",
      terminalId: "default",
      terminalLabel: "Terminal 1",
      lineStart: 12,
      lineEnd: 13,
      text: "cargo test\n2 passed",
    },
    {
      kind: "review-comment",
      filePath: "src/main.rs",
      text: "这里能否改成返回错误？",
      diff: "let a = read()?;\ncheck(a)?;",
    },
    {
      kind: "review-comment",
      filePath: "src/api.ts",
      text: "这两行需要测试",
      diff: "@@ -0,0 +8,2 @@\n+const n = 1;\n+return n;",
    },
  ]);
  for (const record of sent.context!.records) {
    expect(sent.text).toContain(`t3-context://v1/${record.kind}/${record.contextId}`);
  }
});

it("chooses a file stash among several prompts and restores the other with its image", async () => {
  const thread = threadWithHistory("stash-attachments", 1);
  const target = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { maxUploadBytes: 16 * 1024 * 1024 });
  await using screen = await renderActiveThread(thread);
  using _uploads = acceptAttachmentUploads();
  const editor = screen.getByTestId("composer-editor");
  const shortcut = () => userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  const draft = () => useComposerDraftStore.getState().getComposerDraft(target);
  const entries = () => usePromptStashStore.getState().entries;
  const paste = async (text: string, file: File) => {
    await editor.click();
    await insertText(text);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(file);
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
  };
  await paste("Read report", new File(["draft"], "report.pdf", { type: "application/pdf" }));
  await vi.waitFor(() => expect(draft()?.files[0]?.uploadedAttachmentId).toBe("upload-1"));
  await shortcut();
  await vi.waitFor(() => expect(entries()[0]?.files?.[0]?.attachmentId).toBe("upload-1"));
  await paste("Check image", new File([PNG], "shot.png", { type: "image/png" }));
  await vi.waitFor(() => expect(draft()?.images[0]?.name).toBe("shot.png"));
  await shortcut();
  await vi.waitFor(() => expect(entries()[0]?.attachments[0]?.name).toBe("shot.png"));
  await shortcut();
  await expect
    .element(page.getByRole("button", { name: /^Restore stashed prompt/ }))
    .toHaveLength(2);
  await page.getByRole("button", { name: /^Restore stashed prompt: Read report/ }).click();
  await vi.waitFor(() =>
    expect(draft()?.files[0]).toMatchObject({
      name: "report.pdf",
      uploadedAttachmentId: "upload-1",
    }),
  );
  expect(draft()?.prompt).toContain("Read report");
  expect(draft()?.images).toHaveLength(0);
  await page.getByRole("button", { name: /^Stashed prompts/ }).click();
  await page.getByRole("button", { name: /^Restore stashed prompt: Check image/ }).click();
  await vi.waitFor(() => expect(draft()?.images[0]?.name).toBe("shot.png"));
  expect(draft()?.prompt).toContain("Check image");
  expect(draft()?.files[0]?.name).toBe("report.pdf");
  expect(entries()).toHaveLength(0);
});

it("a machine chip stashed in one thread restores with its machine in another", async () => {
  const other = threadWithHistory("thread-stash-restore", 1);
  const asking = threadWithQuestion("thread-stash-question", "Which file should change?");
  using _environment = installFakeEnvironment([other, asking]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-stash-machine");
  const machine = environmentContextRecord(EnvironmentId.make("environment-build"), "Build box");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-stash-machine"),
  });
  drafts.setPrompt(draftId, "Deploy on ");
  drafts.addEnvironmentContexts(draftId, [machine]);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  const pressStashShortcut = async () => {
    await userEvent.click(editor);
    await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  };
  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  // A draft can't stash until the shell snapshot lists its project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await pressStashShortcut();
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));

  // An answer carries no machines, so an open question refuses the restore and keeps the entry.
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${asking.id}` });
  await expect.element(page.getByText("Which file should change?")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);

  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText("Answer 0 for thread-stash-restore.")).toBeVisible();
  await pressStashShortcut();

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, other.id))
      ?.environmentContexts,
  ).toEqual([machine]);
  expect(
    useComposerDraftStore.getState().getComposerDraft(draftId)?.environmentContexts ?? [],
  ).toEqual([]);
});

it("a question that opens while a stashed file is checked keeps a machine stash", async () => {
  const thread = threadWithHistory("thread-stash-late-question", 1);
  const asking = threadWithQuestion("thread-stash-late-question", "Which file should change?");
  const [request] = asking.runtimeRequests ?? [];
  const question = asking.items.at(-1);
  if (!request || !question) throw new Error("threadWithQuestion has no question");
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  usePromptStashStore.getState().stashEntry({
    id: "stash-late-question",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Deploy on ",
    attachments: [],
    files: [
      {
        id: "file-notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        attachmentId: "attachment-notes",
        environmentId: ENVIRONMENT_ID,
      },
    ],
    droppedImageNames: [],
    records: [environmentContextRecord(EnvironmentId.make("environment-build"), "Build box")],
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-stash-late-question.")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));

  // The question opens while the restore still waits on the server's file check.
  await vi.waitFor(() => expect(hasPendingAssetUrl()).toBe(true));
  await emitThreadEvent(thread.id, { type: "turn-item.updated", payload: question });
  await emitThreadEvent(thread.id, { type: "runtime-request.updated", payload: request });
  await expect.element(page.getByText("Which file should change?")).toBeVisible();
  await answerAssetUrls();

  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);
  usePromptStashStore.getState().takeEntry("stash-late-question");
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

function mountChatStyles() {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

it("scans only on project menu demand, opens linked sessions and confirms native imports", async () => {
  using _style = mountChatStyles();
  const thread = threadWithHistory("sessions", 1);
  const linked = threadWithHistory("bound", 1);
  const imported = threadWithHistory("imported", 1);
  using _environment = installFakeEnvironment([thread, linked, imported], {
    agentSessions: true,
    acceptCommands: true,
  });
  const scans: unknown[] = [];
  const imports: unknown[] = [];
  const updatedAt = "2026-01-03T10:10:00Z";
  const candidate = {
    id: "token-1",
    instanceId: "codex",
    title: "External conversation",
    cwd: "/workspace/render",
    updatedAt,
  };
  using _scan = answerRpc(WS_METHODS.agentSessionsScan, (input) => {
    scans.push(input);
    return Effect.succeed({
      candidates: [
        candidate,
        { ...candidate, id: "token-2", title: "Linked conversation", threadId: linked.id },
        { ...candidate, id: "token-3", instanceId: "acpRegistry", title: "Generic ACP" },
      ],
      scannedAt: updatedAt,
      warnings: ["One unreadable file"],
    });
  });
  using _import = answerRpc(WS_METHODS.agentSessionsImport, (input) => {
    imports.push(input);
    return Effect.succeed({ threadId: imported.id, alreadyImported: false, omitted: 3 });
  });
  await using _screen = await renderActiveThread(thread);
  await expect.element(page.getByText("Answer 0 for sessions.")).toBeVisible();
  const dialog = page.getByRole("alertdialog");
  async function openProjectMenu() {
    await page.getByLabelText("Filter threads by project", { exact: true }).click();
    await userEvent.click(page.getByRole("option", { name: /render/ }), { button: "right" });
    await expect.element(page.getByText("Import external history", { exact: true })).toBeVisible();
  }
  await openProjectMenu();
  expect(scans).toEqual([]);
  await page.getByText("Import external history", { exact: true }).click();
  await expect.element(dialog.getByText("One unreadable file")).toBeVisible();
  expect(dialog.getByText("Generic ACP").elements()).toHaveLength(0);
  expect(scans).toEqual([{ projectId: PROJECT_ID }]);
  await dialog.getByText("Linked conversation").click();
  await expect.element(page.getByText("Answer 0 for bound.")).toBeVisible();
  expect(imports).toEqual([]);
  await openProjectMenu();
  await page.getByText("Import external history", { exact: true }).click();
  await dialog.getByText("External conversation").click();
  expect(imports).toEqual([]);
  await dialog.getByRole("button", { name: "Import session" }).click();
  await expect.element(page.getByText("Answer 0 for imported.")).toBeVisible();
  await expect.element(page.getByText("The history view omits 3 turns.")).toBeVisible();
  expect(imports).toEqual([{ projectId: PROJECT_ID, candidateId: "token-1" }]);
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

function exportableThread(
  nativeId = "0a0a622d-e013-4358-a832-ba00c79299c8",
  name = "export-source",
) {
  const thread = threadWithHistory(name, 1);
  const providerThreadId = ProviderThreadId.make(nativeId);
  const runId = RunId.make("e3fee765-fb14-4148-8622-0e7d0cddac4c");
  return {
    ...thread,
    activeProviderThreadId: providerThreadId,
    runs: [{ ...thread.runs[0]!, id: runId, providerThreadId, providerTurnId: "native-turn" }],
    items: thread.items.map((item) => ({ ...item, runId })),
  };
}

async function openThreadExportMenu(thread: FakeThread, source: "keyboard" | "mouse" = "keyboard") {
  if (!readThreadShell(scopeThreadRef(ENVIRONMENT_ID, thread.id))) {
    await act(() => emitThreadShell(thread));
  }
  const row = page.getByText(thread.title, { exact: true }).first();
  await vi.waitFor(() => expect(row.element().closest("[data-sidebar-row]")).not.toBeNull());
  const sidebarRow = row.element().closest<HTMLElement>("[data-sidebar-row]")!;
  sidebarRow.focus();
  if (source === "keyboard") {
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  } else {
    await userEvent.click(row, { button: "right" });
  }
  await vi.waitFor(() => expect(document.body.innerText, source).toContain("Export Markdown"));
}

it("hands the original thread to Codex and keeps the draft through failed sync and retry", async () => {
  const nativeId = "0a0a622d-e013-4358-a832-ba00c79299c8";
  const handoffId = "aa203546-d357-4006-9335-66f0964de498";
  const thread = exportableThread(nativeId, "handoff-source");
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _style = mountChatStyles();
  using _environment = installFakeEnvironment([thread], {
    threadExport: true,
    nativeSessionHandoff: true,
    acceptCommands: true,
  });
  const release: unknown[] = [];
  const reclaim: unknown[] = [];
  const cwd = "/workspace/project & tools";
  using _release = answerRpc(WS_METHODS.agentSessionsReleaseNative, (input) => {
    release.push(input);
    return Effect.succeed({ nativeId, cwd, handoffId });
  });
  using _reclaim = answerRpc(WS_METHODS.agentSessionsReclaimNative, (input) => {
    reclaim.push(input);
    if (reclaim.length === 1) return Effect.die("Codex still active");
    const next = threadWithHistory("handoff-source", 2);
    return Effect.promise(() => emitThreadShell({ ...next, nativeHandoffId: null })).pipe(
      Effect.as({ addedTurns: 1 }),
    );
  });
  await using screen = await renderActiveThread(thread);
  const editor = screen.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await editor.click();
  await insertText("keep this draft");
  await openThreadExportMenu(thread);
  await vi.waitFor(() => expect(document.body.innerText).toContain("Continue in Codex"));
  await page.getByText("Continue in Codex", { exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toBeVisible();
  expect(release).toEqual([]);
  await dialog.getByRole("button", { name: "Continue in Codex" }).click();
  await vi.waitFor(() => expect(document.body.innerText).toContain(`codex resume ${nativeId}`));
  await expect.element(dialog.getByText(cwd)).toBeVisible();
  expect(release).toEqual([{ threadId: thread.id, expectedLastRunId: thread.runs[0]!.id }]);
  await dialog.getByRole("button", { name: "Close" }).click();
  const sync = page.getByRole("button", { name: "Sync and return to Ice" });
  await vi.waitFor(() => expect(document.body.innerText).toContain("Sync and return to Ice"));
  await expect.element(editor).not.toBeInTheDocument();
  await act(() => emitThreadShell({ ...thread, nativeHandoffId: handoffId }));
  await vi.waitFor(() => expect(readThreadShell(ref)?.source.nativeHandoffId).toBe(handoffId));
  await sync.click();
  await vi.waitFor(() => expect(reclaim).toHaveLength(1));
  await expect
    .element(page.getByText("Sync failed. This thread is still read-only."))
    .toBeVisible();
  await expect.element(page.getByText("Codex still active")).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt).toBe("keep this draft");
  await expect.element(editor).not.toBeInTheDocument();
  await sync.click();
  await vi.waitFor(() => expect(reclaim).toHaveLength(2));
  await vi.waitFor(() =>
    expect(
      appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection.runs,
    ).toHaveLength(2),
  );
  await expect.element(page.getByText("Answer 1 for handoff-source.")).toBeVisible();
  await expect.element(editor).toHaveTextContent("keep this draft");
  expect(reclaim).toEqual([
    { threadId: thread.id, handoffId },
    { threadId: thread.id, handoffId },
  ]);
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("ignores an invalid native handoff result and never offers a different session to resume", async () => {
  const thread = exportableThread("81566ec0-9ab5-4564-8551-14160340747e", "handoff-invalid");
  using _style = mountChatStyles();
  using _environment = installFakeEnvironment([thread], {
    nativeSessionHandoff: true,
    threadExport: true,
    acceptCommands: true,
  });
  using _release = answerRpc(WS_METHODS.agentSessionsReleaseNative, () =>
    Effect.succeed({
      nativeId: "a2655bb4-fb89-4e1e-87d6-20c3c616b824",
      handoffId: "2a5411d5-8bae-41c9-8103-6b7c7af09f81",
      cwd: "/workspace",
    }),
  );
  await using screen = await renderActiveThread(thread);
  await expect.element(page.getByText("Answer 0 for handoff-invalid.")).toBeVisible();
  await openThreadExportMenu(thread);
  await page.getByText("Continue in Codex", { exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Continue in Codex" }).click();
  await expect.element(page.getByText("Could not verify the handoff to Codex.")).toBeVisible();
  expect(document.body.innerText).not.toContain("codex resume");
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${thread.title}` }))
    .toBeVisible();
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("restores native handoff from the server and rejects stale send and rollback commands", async () => {
  const thread = {
    ...exportableThread("81566ec0-9ab5-4564-8551-14160340747e", "handoff-reopened"),
    nativeHandoffId: "a2655bb4-fb89-4e1e-87d6-20c3c616b824",
  };
  using _style = mountChatStyles();
  using _environment = installFakeEnvironment([thread], {
    nativeSessionHandoff: true,
    acceptCommands: true,
    editFromHere: true,
    conversationRollback: true,
  });
  await using screen = await renderActiveThread(thread);
  await expect.element(page.getByText("Answer 0 for handoff-reopened.")).toBeVisible();
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const sync = page.getByRole("button", { name: "Sync and return to Ice" });
  await expect.element(sync).toBeEnabled();
  await act(() => emitThreadShell({ ...thread, nativeHandoffId: null }));
  await vi.waitFor(() => expect(readThreadShell(ref)?.source.nativeHandoffId).toBeNull());
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${thread.title}` }))
    .not.toBeInTheDocument();
  expect(page.getByRole("button", { name: "Edit from here" }).elements()).toHaveLength(0);
  const options = { reportFailure: false };
  const send = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId: ENVIRONMENT_ID,
      input: {
        threadId: thread.id,
        runtimeMode: "full-access",
        interactionMode: "default",
        message: {
          messageId: MessageId.make("stale"),
          role: "user",
          text: "/compact",
          attachments: [],
        },
      },
    },
    options,
  );
  const runId = thread.runs[0]!.id;
  const rollback = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.rollback,
    {
      environmentId: ENVIRONMENT_ID,
      input: {
        type: "thread.rollback",
        threadId: thread.id,
        beforeRunId: runId,
        expectedLastRunId: runId,
      },
    },
    options,
  );
  expect(send._tag).toBe("Failure");
  expect(rollback._tag).toBe("Failure");
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("blocks stale native handoff from the header if work starts before confirmation", async () => {
  const thread = exportableThread("a75ce362-4ff1-44c9-b679-617c7d177d6e", "handoff-stale");
  using _style = mountChatStyles();
  using _environment = installFakeEnvironment([thread], {
    nativeSessionHandoff: true,
    acceptCommands: true,
  });
  const calls: unknown[] = [];
  using _release = answerRpc(WS_METHODS.agentSessionsReleaseNative, (input) => {
    calls.push(input);
    return Effect.fail({ message: "Unexpected handoff" });
  });
  await using _screen = await renderActiveThread(thread);
  await expect.element(page.getByText("Answer 0 for handoff-stale.")).toBeVisible();
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  if (!readThreadShell(ref)) await act(() => emitThreadShell(thread));
  await vi.waitFor(() =>
    expect(readThreadShell(ref)?.activeProviderThreadId).toBe(thread.activeProviderThreadId),
  );
  await page.getByRole("button", { name: `Thread actions for ${thread.title}` }).click();
  await vi.waitFor(() => expect(document.body.innerText).toContain("Continue in Codex"));
  await page.getByText("Continue in Codex", { exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toBeVisible();
  const queued = {
    ...threadWithHistory("handoff-stale", 2).runs[1]!,
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  await act(() => emitThreadEvent(thread.id, { type: "run.created", payload: queued }));
  await vi.waitFor(() =>
    expect(
      appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection.runs.at(-1)
        ?.status,
    ).toBe("queued"),
  );
  await dialog.getByRole("button", { name: "Continue in Codex" }).click();
  await expect
    .element(page.getByText("This thread can no longer be handed off to Codex."))
    .toBeVisible();
  expect(calls).toEqual([]);
});

it("exports a Codex copy only after confirmation and offers a command without running it", async () => {
  const thread = exportableThread();
  using _style = mountChatStyles();
  using _environment = installFakeEnvironment([thread], {
    threadExport: true,
    acceptCommands: true,
  });
  const calls: unknown[] = [];
  const nativeId = "c7e3de2e-dd39-4c91-b661-46ba0b8ecf65";
  const cwd = "/workspace/project & tools";
  using _copy = answerRpc(ORCHESTRATION_V2_WS_METHODS.exportCodexCopy, (input) => {
    calls.push(input);
    return Effect.succeed({ nativeId, cwd });
  });
  await using _screen = await renderActiveThread(thread);
  await expect.element(page.getByText("Answer 0 for export-source.")).toBeVisible();
  const item = page.getByText("Export as Codex copy", { exact: true });
  await openThreadExportMenu(thread);
  expect(page.getByText("Continue in Codex", { exact: true }).elements()).toHaveLength(0);
  const before = [...dispatchedCommands()];
  await item.click();
  const dialog = page.getByRole("alertdialog");
  await vi.waitFor(() =>
    expect(dialog.element().textContent).toContain(
      "current verifiable segment of native Codex history",
    ),
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await vi.waitFor(() => expect(dialog.elements()).toHaveLength(0));
  expect(calls).toEqual([]);
  await openThreadExportMenu(thread);
  await item.click();
  await dialog.getByRole("button", { name: "Create copy" }).click();
  await vi.waitFor(() => expect(document.body.innerText).toContain(`codex resume ${nativeId}`));
  await expect.element(dialog.getByText("Render scenarios", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText(cwd, { exact: true })).toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "Copy command" })).toBeVisible();
  using clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await dialog.getByRole("button", { name: "Copy command" }).click();
  expect(clipboard.mock.calls).toEqual([[`codex resume ${nativeId}`]]);
  expect(calls).toEqual([{ threadId: thread.id, expectedLastRunId: thread.runs[0]!.id }]);
  expect(dispatchedCommands()).toEqual(before);
  await dialog.getByRole("button", { name: "Close" }).click();
  await vi.waitFor(() => expect(dialog.elements()).toHaveLength(0));
});

it("blocks a stale Codex copy confirmation when a different run finishes", async () => {
  const thread = exportableThread();
  using _style = mountChatStyles();
  using _environment = installFakeEnvironment([thread], { threadExport: true });
  const calls: unknown[] = [];
  using _copy = answerRpc(ORCHESTRATION_V2_WS_METHODS.exportCodexCopy, (input) => {
    calls.push(input);
    return Effect.die("Unexpected request for a stale Codex copy");
  });
  await using _screen = await renderActiveThread(thread);
  await expect.element(page.getByText("Answer 0 for export-source.")).toBeVisible();
  await openThreadExportMenu(thread, "mouse");
  await page.getByText("Export as Codex copy", { exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toBeVisible();
  const next = {
    ...thread.runs[0]!,
    id: RunId.make("0249ba84-5108-4223-ade3-16a790c77fad"),
    ordinal: 2,
  };
  await act(() => emitThreadShell({ ...thread, runs: [...thread.runs, next] }));
  await vi.waitFor(() =>
    expect(readThreadShell(scopeThreadRef(ENVIRONMENT_ID, thread.id))?.latestRun?.runId).toBe(
      next.id,
    ),
  );
  await dialog.getByRole("button", { name: "Create copy" }).click();
  await vi.waitFor(() => expect(dialog.elements()).toHaveLength(0));
  await expect
    .element(page.getByText("Export is no longer available for this thread."))
    .toBeVisible();
  expect(calls).toEqual([]);
});

it("exports Markdown from the thread endpoint without reconstructing the visible timeline", async () => {
  const thread = threadWithHistory("export-markdown", 1);
  using _style = mountChatStyles();
  using _environment = installFakeEnvironment([thread], { threadExport: true });
  const fallback = globalThis.fetch;
  const markdown = "# 从服务端导出\n\n**Completed**\n";
  let status = 409;
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith(`/api/orchestration/threads/${thread.id}/export.md`)) {
      if (status !== 200)
        return Promise.resolve(Response.json({ message: "unavailable" }, { status }));
      return Promise.resolve(
        new Response(markdown, { headers: { "Content-Type": "text/markdown; charset=utf-8" } }),
      );
    }
    return fallback(input, init);
  });
  const downloads: Array<{ name: string; content: Promise<string> }> = [];
  using _download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push({
      name: this.download,
      content: fetch(this.href).then((response) => response.text()),
    });
  });
  await using _screen = await renderActiveThread(thread);
  await expect.element(page.getByText("Answer 0 for export-markdown.")).toBeVisible();
  await openThreadExportMenu(thread);
  expect(page.getByText("Export as Codex copy", { exact: true }).elements()).toHaveLength(0);
  await page.getByText("Export Markdown", { exact: true }).click();
  await expect.element(page.getByText("There are no finished messages to export.")).toBeVisible();
  expect(downloads).toEqual([]);
  status = 422;
  await openThreadExportMenu(thread);
  await page.getByText("Export Markdown", { exact: true }).click();
  await expect.element(page.getByText("This provider is unavailable for export.")).toBeVisible();
  expect(downloads).toEqual([]);
  status = 200;
  await openThreadExportMenu(thread);
  await page.getByText("Export Markdown", { exact: true }).click();
  await vi.waitFor(() => expect(downloads).toHaveLength(1));
  expect(downloads[0]!.name).toBe(`Ice - ${thread.title}.md`);
  expect(await downloads[0]!.content).toBe(markdown);
});

async function reportGitCheckout(isRepo = true) {
  await act(() =>
    emitVcsStatus({
      _tag: "snapshot",
      remote: null,
      local: {
        isRepo,
        hasPrimaryRemote: false,
        isDefaultRef: isRepo,
        refName: isRepo ? "main" : null,
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
      },
    }),
  );
}

it("forks only a completed response, choosing the source checkout or an independent worktree", async () => {
  const original = threadWithHistory("fork-source", 2);
  const runId = RunId.make("e3fee765-fb14-4148-8622-0e7d0cddac4c");
  const thread = {
    ...original,
    runs: [
      { ...original.runs[0]!, id: runId },
      { ...original.runs[1]!, status: "failed" as const },
    ],
    items: original.items.map((item) =>
      item.runId === original.runs[0]!.id ? { ...item, runId } : item,
    ),
  };
  using _environment = installFakeEnvironment([thread], {
    holdCommand: (command) => command.type === "thread.fork",
    acceptCommands: true,
  });
  await using _screen = await renderActiveThread(thread);
  await expect.element(page.getByText("Answer 1 for fork-source.")).toBeVisible();
  expect(page.getByRole("button", { name: "Edit from here" }).elements()).toHaveLength(0);
  await reportGitCheckout();
  const fork = page.getByRole("button", { name: "Fork from this response" });
  await expect.element(fork).toBeInTheDocument();
  expect(fork.elements()).toHaveLength(1);
  for (const label of ["Current checkout", "New worktree"]) {
    await fork.click();
    await page.getByRole("menuitem", { name: label }).click();
    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
        label === "New worktree" ? 2 : 1,
      ),
    );
    const command = dispatchedCommands()
      .filter((command) => command.type === "thread.fork")
      .at(-1);
    expect(command).toMatchObject({
      sourceThreadId: thread.id,
      targetThreadId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      sourcePoint: { type: "run", runId },
    });
    if (label === "New worktree")
      expect(command?.workspaceStrategy).toEqual({ type: "worktree", baseRef: "HEAD" });
    else expect(command).not.toHaveProperty("workspaceStrategy");
    await act(() => rejectPendingCommand("Fork denied"));
    await expect.element(fork).toBeEnabled();
  }
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
});

it.each([
  { action: "stay", edit: false },
  { action: "leave", edit: false },
  { action: "stay", edit: true },
  { action: "leave", edit: true },
])(
  "opens a late fork only while still on the source thread ($action, edit=$edit)",
  async ({ action, edit }) => {
    using _style = edit ? mountChatStyles() : null;
    const original = threadWithHistory((edit ? "edit-" : "fork-") + action, 1);
    const runId = RunId.make("2390b7cb-f01a-4a5a-a9b8-bf268109394d");
    const thread = {
      ...original,
      runs: [{ ...original.runs[0]!, id: runId }],
      items: original.items.map((item) => ({ ...item, runId })),
    };
    const other = threadWithHistory("other-" + action, 1);
    using _environment = installFakeEnvironment([thread, other], {
      acceptCommands: true,
      editFromHere: edit,
    });
    const source = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    if (edit) useComposerDraftStore.getState().setPrompt(source, "Unsent source draft");
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.viewport(1400, 900);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _screen = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    await reportGitCheckout();
    if (edit) {
      await page.getByRole("button", { name: "Edit from here" }).click();
      await expect.element(page.getByRole("button", { name: "Edit in new thread" })).toHaveFocus();
      await page.getByRole("button", { name: "Cancel" }).click();
      expect(dispatchedCommands().some((command) => command.type === "thread.fork")).toBe(false);
      await page.getByRole("button", { name: "Edit from here" }).click();
      await page
        .getByRole("button", { name: action === "stay" ? "Edit in new thread" : "New worktree" })
        .click();
    } else {
      const fork = page.getByRole("button", { name: "Fork from this response" });
      await expect.element(fork).toHaveAttribute("aria-haspopup", "menu");
      await fork.click();
      await page.getByRole("menuitem", { name: "New worktree" }).click();
    }
    await vi.waitFor(() =>
      expect(dispatchedCommands().some((command) => command.type === "thread.fork")).toBe(true),
    );
    const command = dispatchedCommands().find((command) => command.type === "thread.fork")!;
    expect(command.sourcePoint).toEqual({ type: edit ? "before_run" : "run", runId });
    if (edit && action === "stay") expect(command).not.toHaveProperty("workspaceStrategy");
    else expect(command.workspaceStrategy).toEqual({ type: "worktree", baseRef: "HEAD" });
    if (action === "leave") {
      await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
      await expect.element(page.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
    }
    const target = threadWithHistory(command.targetThreadId, edit ? 0 : 1);
    await act(() => emitThreadShell(target));
    await expect.element(page.getByText(target.title, { exact: true }).first()).toBeVisible();
    const expected = action === "leave" ? other : target;
    if (edit) {
      const draft = useComposerDraftStore.getState().getComposerDraft;
      expect(draft(source)?.prompt).toBe("Unsent source draft");
      expect(draft(scopeThreadRef(ENVIRONMENT_ID, target.id))?.prompt).toBe(
        `${thread.id}: question 0`,
      );
      expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
        1,
      );
      expect(
        dispatchedCommands().some(
          (command) =>
            command.type === "message.dispatch" ||
            command.type === "checkpoint.rollback" ||
            command.type === "thread.rollback.check" ||
            command.type === "thread.rollback",
        ),
      ).toBe(false);
    }
    if (edit && action === "stay") {
      await expect
        .element(page.getByTestId("composer-editor"))
        .toHaveTextContent(`${thread.id}: question 0`);
    } else {
      await expect.element(page.getByText(`Answer 0 for ${expected.id}.`)).toBeVisible();
    }
    expect(router.latestLocation.pathname).toBe(`/${ENVIRONMENT_ID}/${expected.id}`);
  },
);

it("checks attachments before editing a prompt and excludes server-blocked, steer and system messages", async () => {
  using _style = mountChatStyles();
  const original = threadWithHistory("edit-guard", 4);
  const runId = RunId.make("dfb60e08-29b8-41b8-b9a2-0e07349d2cc9");
  const lastId = RunId.make("8912fa24-b2ed-42d1-aa2f-22768c0483e0");
  const thread: FakeThread = {
    ...original,
    runs: original.runs.map((run, index) => ({
      ...run,
      id: index === 0 ? runId : index === 3 ? lastId : run.id,
      iceCanRollback: index === 0,
      iceEditablePrompt: index !== 1,
    })),
    items: original.items.map((item) => {
      if (item.runId === original.runs[0]!.id) {
        if (item.type !== "user_message") return { ...item, runId };
        return {
          ...item,
          runId,
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make("gone"),
              name: "expired.txt",
              mimeType: "text/plain",
              sizeBytes: 5,
            },
          ],
        };
      }
      if (item.runId === original.runs[3]!.id)
        return item.type === "user_message"
          ? { ...item, runId: lastId, createdBy: "agent", creationSource: "server" }
          : { ...item, runId: lastId };
      if (item.type !== "user_message") return item;
      if (item.runId === original.runs[2]!.id) return { ...item, inputIntent: "steer" };
      return item;
    }),
  };
  using _environment = installFakeEnvironment([thread], {
    editFromHere: true,
    conversationRollback: true,
    maxUploadBytes: 1024,
    acceptCommands: true,
  });
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/edit-missing", expiresAt: 0 }),
  );
  let attachmentResponse = new Response(null, { status: 404 });
  const originalFetch = globalThis.fetch;
  using _fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((url, init) =>
      String(url).endsWith("/edit-missing")
        ? Promise.resolve(attachmentResponse.clone())
        : originalFetch(url, init),
    );
  await using _screen = await renderActiveThread(thread);
  const edit = page.getByRole("button", { name: "Edit from here" });
  await expect.element(edit).toBeInTheDocument();
  expect(edit.elements()).toHaveLength(1);
  await edit.click();
  await page.getByRole("button", { name: "Edit in new thread" }).click();
  await expect
    .element(page.getByText(/Could not restore attachment: expired.txt/).first())
    .toBeVisible();
  attachmentResponse = new Response("cut");
  await edit.click();
  await page.getByRole("button", { name: "Rewind this thread" }).click();
  await page.getByRole("button", { name: "Remove history and edit" }).click();
  await expect.element(page.getByText(/attachment that cannot be restored/).first()).toBeVisible();
  expect(
    dispatchedCommands().some(
      (command) =>
        command.type === "thread.fork" ||
        command.type === "message.dispatch" ||
        command.type === "thread.rollback",
    ),
  ).toBe(false);
});

it("invalidates a conversation rollback if a new last run arrives before confirmation", async () => {
  using _style = mountChatStyles();
  const original = threadWithHistory("rollback-stale", 1);
  const runId = RunId.make("f1c77e6e-cbd0-4103-be42-bb079f52b7b0");
  const thread = {
    ...original,
    runs: [{ ...original.runs[0]!, id: runId, iceCanRollback: true }],
    items: original.items.map((item) => ({ ...item, runId })),
  };
  using _environment = installFakeEnvironment([thread], {
    editFromHere: true,
    conversationRollback: true,
    acceptCommands: true,
  });
  await using _screen = await renderActiveThread(thread);
  const edit = page.getByRole("button", { name: "Edit from here" });
  await edit.click();
  await page.getByRole("button", { name: "Rewind this thread" }).click();
  const confirm = page.getByRole("button", { name: "Remove history and edit" });
  await expect.element(confirm).toBeEnabled();
  const newRun = {
    ...threadWithHistory("rollback-stale", 2).runs[1]!,
    id: RunId.make("a47bf84e-6f4d-484f-b396-c35a740dcb79"),
  };
  await act(() => emitThreadEvent(thread.id, { type: "run.created", payload: newRun }));
  await expect.element(confirm).toBeDisabled();
  await expect.element(page.getByText(/The thread changed/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  const checks = dispatchedCommands().filter((command) => command.type === "thread.rollback.check");
  expect(checks).toEqual([
    expect.objectContaining({ beforeRunId: runId, expectedLastRunId: runId }),
  ]);
  expect(dispatchedCommands().some((command) => command.type === "thread.rollback")).toBe(false);
  await act(() =>
    emitThreadEvent(thread.id, {
      type: "run.updated",
      payload: { ...newRun, status: "running", completedAt: null },
    }),
  );
  await vi.waitFor(() => expect(edit.elements()).toHaveLength(0));
});

it("requires a second confirmation for conversation rollback, blocks drafts and locks input until acknowledgement", async () => {
  using _style = mountChatStyles();
  const original = threadWithHistory("rollback", 2);
  const beforeRunId = RunId.make("24d3fb4b-1b2b-4884-8d1d-aca915c8c75d");
  const expectedLastRunId = RunId.make("8941cb3b-a4ff-491b-941a-15fb92183424");
  const thread = {
    ...original,
    runs: [
      { ...original.runs[0]!, id: beforeRunId, iceCanRollback: true },
      { ...original.runs[1]!, id: expectedLastRunId },
    ],
    items: original.items.map((item) => ({
      ...item,
      runId: item.runId === original.runs[0]!.id ? beforeRunId : expectedLastRunId,
    })),
  };
  let refuse = true;
  let refuseCheck = true;
  using _environment = installFakeEnvironment([thread], {
    editFromHere: true,
    conversationRollback: true,
    acceptCommands: true,
    holdCommand: (command) =>
      (command.type === "thread.rollback" && refuse) ||
      (command.type === "thread.rollback.check" && refuseCheck),
  });
  await using _screen = await renderActiveThread(thread);
  const editor = page.getByTestId("composer-editor");
  const edit = page.getByRole("button", { name: "Edit from here" });
  const rollback = page.getByRole("button", { name: "Rewind this thread" });
  const confirm = page.getByRole("button", { name: "Remove history and edit" });
  const cancel = page.getByRole("button", { name: "Cancel" });
  const requests = () =>
    dispatchedCommands().filter((command) => command.type === "thread.rollback");
  const checks = () =>
    dispatchedCommands().filter((command) => command.type === "thread.rollback.check");
  await expect.element(page.getByText("Answer 1 for rollback.")).toBeVisible();
  await edit.last().click();
  await expect.element(page.getByRole("button", { name: "Edit in new thread" })).toBeEnabled();
  expect(rollback.elements()).toHaveLength(0);
  expect(checks()).toEqual([]);
  await cancel.click();
  await edit.first().click();
  await vi.waitFor(() =>
    expect(checks()).toEqual([
      {
        type: "thread.rollback.check",
        commandId: expect.any(String),
        threadId: thread.id,
        beforeRunId,
        expectedLastRunId,
      },
    ]),
  );
  expect(rollback.elements()).toHaveLength(0);
  await act(() => rejectPendingCommand("Check unavailable"));
  expect(rollback.elements()).toHaveLength(0);
  expect(page.getByText(/Check unavailable/).elements()).toHaveLength(0);
  await expect.element(page.getByRole("button", { name: "Edit in new thread" })).toBeEnabled();
  refuseCheck = false;
  await cancel.click();
  await editor.click();
  await insertText("unsent");
  await edit.first().click();
  await expect.element(rollback).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Edit in new thread" })).toBeEnabled();
  await cancel.click();
  await editor.click();
  await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));
  await edit.first().click();
  await rollback.click();
  await expect.element(confirm).toBeEnabled();
  await cancel.click();
  expect(requests()).toEqual([]);
  await edit.first().click();
  await rollback.click();
  await confirm.click();
  await vi.waitFor(() =>
    expect(requests()).toEqual([
      {
        type: "thread.rollback",
        commandId: expect.any(String),
        threadId: thread.id,
        beforeRunId,
        expectedLastRunId,
      },
    ]),
  );
  expect(editor.element().closest("[inert]")).not.toBeNull();
  await act(() => rejectPendingCommand("History changed"));
  await expect.element(page.getByText(/History changed/).first()).toBeVisible();
  expect(editor.element().closest("[inert]")).toBeNull();
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));
  refuse = false;
  await edit.first().click();
  await rollback.click();
  await confirm.click();
  await expect.element(editor).toHaveTextContent("rollback: question 0");
  expect(requests()).toHaveLength(2);
  expect(checks()).toHaveLength(5);
  expect(
    dispatchedCommands().some(
      (command) =>
        command.type === "thread.fork" ||
        command.type === "message.dispatch" ||
        command.type === "checkpoint.rollback",
    ),
  ).toBe(false);
});

it("starts a new worktree from the composer and keeps the draft on refusal without a root resend", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const draftId = DraftId.make("draft-worktree");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-worktree"),
      envMode: "local",
      branch: "main",
    });
  using launch = holdRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await reportGitCheckout();
  await page.getByRole("combobox", { name: "Workspace" }).click();
  await page.getByRole("option", { name: "New worktree" }).click();
  await editor.click();
  await insertText("isolate this");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]).toMatchObject({
    workspaceStrategy: { type: "worktree", baseRef: "main" },
    initialMessage: { text: "isolate this" },
  });
  launch.release();
  await expect.element(editor).toHaveTextContent("isolate this");
  expect(useComposerDraftStore.getState().getDraftSession(draftId)?.envMode).toBe("worktree");
  await reportGitCheckout(false);
  await editor.click();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText(/A new worktree is unavailable here/).first()).toBeVisible();
  await expect.element(editor).toHaveTextContent("isolate this");
  expect(launch.calls).toHaveLength(1);
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
  await page.getByRole("combobox", { name: "Workspace" }).click();
  await page.getByRole("option", { name: "Current checkout" }).click();
  await editor.click();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(2));
  expect(launch.calls[1]).toMatchObject({
    workspaceStrategy: { type: "root" },
    initialMessage: { text: "isolate this" },
  });
});

it("a failed image-only first send of a new thread keeps the new draft", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-image-only-interrupted");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-image-only-interrupted"),
    });
  // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
  using launch = holdRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]).toMatchObject({
    initialMessage: {
      attachments: [{ id: "upload-1", type: "image" }],
      context: { version: 1, records: [{ kind: "image", attachmentId: "upload-1" }] },
    },
  });
  await userEvent.keyboard("next draft");
  await expect.element(editor).toHaveTextContent("next draft");
  launch.release();

  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await expect.element(editor).toHaveTextContent("next draft");
  // With no text there is nothing to copy.
  expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
});

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it("opens the thread actions menu for an older settled thread the shell leaves out", async () => {
  const thread = { ...threadWithHistory("older-settled", 1), olderSettled: true as const };
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("older-settled: question 0")).toBeVisible();

  await page.getByRole("button", { name: `Thread actions for ${thread.title}` }).click();
  // Without a bound the poll runs to the test deadline and reports a bare timeout.
  await expect
    .element(page.getByRole("menuitem", { name: "Rename thread" }), { timeout: 5_000 })
    .toBeVisible();
});

it("retains each thread's diff selection when returning from another thread or Settings", async () => {
  const a = threadWithHistory("diff-selection-a", 1);
  const b = threadWithHistory("diff-selection-b", 1);
  using _environment = installFakeEnvironment([a, b]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const aRef = scopeThreadRef(ENVIRONMENT_ID, a.id);
  const bRef = scopeThreadRef(ENVIRONMENT_ID, b.id);
  useRightPanelStore.getState().open(aRef, "diff");
  useRightPanelStore.getState().open(bRef, "diff");
  useDiffPanelStore.getState().selectBranchBaseRef(bRef, "origin/release");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${a.id}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  await act(() => useDiffPanelStore.getState().selectGitScope(aRef, "unstaged"));

  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: b.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${b.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, bRef)).toEqual({
    kind: "branch",
    baseRef: "origin/release",
  });
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, aRef)).toEqual({
    kind: "unstaged",
  });

  await act(() => useDiffPanelStore.getState().selectTurn(aRef, a.runs[0]!.id));
  await act(() => router.navigate({ to: "/settings/general" }));
  await expect
    .element(page.getByRole("heading", { name: "Time format", exact: true }))
    .toBeVisible();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(
    selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, aRef),
  ).toMatchObject({
    kind: "turn",
    turnId: a.runs[0]!.id,
  });
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("opening a thread or returning to the window on a touch tablet does not focus the composer", async () => {
  const realMatchMedia = window.matchMedia.bind(window);
  using _touch = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  const first = threadWithHistory("thread-29469-a", 1);
  const second = threadWithHistory("thread-29469-b", 1);
  using _environment = installFakeEnvironment([first, second]);
  // iPad Pro 11 in landscape: the desktop layout, above max-sm.
  await page.viewport(1194, 834);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${first.id}.`)).toBeVisible();

  // Fake frames hold the next thread entry's focus frame until the test advances it.
  using _timers = fakeTimers();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: second.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${second.id}.`)).toBeVisible();
  vi.advanceTimersToNextFrame();
  // Focusing the editor raises the on-screen keyboard, which shrinks the page on iPadOS.
  expect(document.activeElement).not.toBe(composer.element());

  // ChatView waits two frames after window focus before refocusing the composer.
  window.dispatchEvent(new FocusEvent("focus"));
  vi.advanceTimersToNextFrame();
  vi.advanceTimersToNextFrame();
  expect(document.activeElement).not.toBe(composer.element());
});

it("a mounted thread view lets go of the thread structures it has replaced", async () => {
  // Items are shared with the fixture, so a reopen's snapshot also carries the earlier updates.
  const history = threadWithHistory("updated", 3);
  const items = [...history.items];
  const updated = { ...history, items };
  const other = threadWithHistory("other", 3);
  using _environment = installFakeEnvironment([updated, other]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const open = async (threadId: ThreadId, text: string) => {
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId },
      }),
    );
    await expect.element(page.getByText(text).first()).toBeVisible();
  };
  const structureAtom = environmentThreadDetails.quietThreadAtom(
    scopeThreadRef(ENVIRONMENT_ID, updated.id),
  );

  // Each round, a new answer arrives while the thread is shown, then the user switches away.
  const shown: Array<WeakRef<object>> = [];
  await open(other.id, "Answer 2 for other.");
  for (let round = 0; round < 6; round++) {
    await open(updated.id, round === 0 ? "Answer 2 for updated." : `Update ${round - 1}.`);
    const update = assistantItem(
      updated.id,
      RunId.make("updated-run-2"),
      `updated-update-${round}`,
      6 + round,
      `Update ${round}.`,
    );
    items.push(update);
    await act(() => emitThreadEvent(updated.id, { type: "turn-item.updated", payload: update }));
    await expect.element(page.getByText(`Update ${round}.`)).toBeVisible();
    shown.push(new WeakRef(appAtomRegistry.get(structureAtom)!.projection));
    await open(other.id, "Answer 2 for other.");
  }
  await cdp().send("HeapProfiler.collectGarbage");

  // The thread keeps its latest structure, and the timeline may remember the one before it.
  const kept = shown.slice(0, -2).flatMap((structure, round) => (structure.deref() ? [round] : []));
  expect(kept).toEqual([]);
});

it("a shortcut conditioned on rightPanelOpen sees the thread's open right panel", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("thread-panel-shortcut", 1);
  using _environment = installFakeEnvironment([thread], {
    keybindings: mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "ctrl+t", command: "rightPanel.new", when: "rightPanelOpen && !terminalFocus" },
        { key: "ctrl+t", command: "rightPanel.toggle", when: "!rightPanelOpen" },
      ]),
    ),
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  const toggle = page.getByRole("button", { name: "Toggle right panel", exact: true });
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await page.getByRole("button", { name: /^Files/ }).click();
  await composer.click();
  await userEvent.keyboard("{Control>}t{/Control}");
  await expect.element(page.getByRole("menuitem", { name: /Files/ })).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
});

it("selecting a side-chat tab focuses that side chat's composer", async () => {
  const parent = threadWithHistory("focus-parent", 1);
  // The shell loaded by the file's first test stays; a family read serves side chats added later.
  const sideChat = (name: string) => ({
    ...threadWithHistory(name, 1),
    sideChatOf: parent.id,
    olderSettled: true as const,
  });
  const side = sideChat("focus-side");
  const otherSide = sideChat("focus-other-side");
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, side, otherSide]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  useRightPanelStore.getState().openThread(parentRef, otherSide.id);
  useRightPanelStore.getState().openThread(parentRef, side.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  const mainEditor = screen.getByRole("textbox", { name: `Message ${parent.title}`, exact: true });
  const sideEditor = screen.getByRole("textbox", { name: `Message ${side.title}`, exact: true });
  await expect.element(sideEditor).toBeVisible();
  await userEvent.click(mainEditor);
  await userEvent.keyboard("main draft");

  await userEvent.click(screen.getByRole("button", { name: otherSide.title, exact: true }));
  const otherEditor = screen.getByRole("textbox", {
    name: `Message ${otherSide.title}`,
    exact: true,
  });
  await expect.element(otherEditor).toHaveFocus();
  await userEvent.keyboard("other draft");
  await expect.element(otherEditor).toHaveTextContent("other draft");

  await userEvent.click(screen.getByRole("button", { name: side.title, exact: true }));
  await expect.element(sideEditor).toHaveFocus();
  await expect.element(mainEditor).toHaveTextContent("main draft");
});

it("a subagent tab shows its read-only bar under no header of its own", async () => {
  const parent = threadWithHistory("subagent-parent", 1);
  const subagent = {
    ...threadWithHistory("subagent-child", 1),
    providerSubagentOf: parent.id,
    olderSettled: true as const,
  };
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, subagent]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  useRightPanelStore.getState().openThread(parentRef, subagent.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const pane = screen.getByTestId("side-thread-pane");
  // No header of its own: the tab names it, and only a side chat has actions to put in one.
  await expect.element(pane.getByRole("heading", { name: subagent.title })).not.toBeInTheDocument();
  await expect.element(pane.getByText("Runs on its own")).toBeVisible();
  await expect.element(pane.getByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${subagent.title}`, exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${parent.title}`, exact: true }))
    .toBeVisible();
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("opens the recorded first Ice turn from the panel when the checkout has no Git repository", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const thread = {
    ...threadWithHistory("history-without-checkout", 1),
    olderSettled: true as const,
    worktreePath: "/workspace/removed-checkout",
  };
  const run = { ...thread.runs[0]!, iceDiffTurnCount: 1 };
  using _environment = installFakeEnvironment([{ ...thread, runs: [run] }]);
  const getTurn = vi.fn(() =>
    Effect.succeed({
      threadId: thread.id,
      fromTurnCount: 0,
      toTurnCount: 1,
      iceRunId: run.id,
      diff: "diff --git a/ice.txt b/ice.txt\n--- a/ice.txt\n+++ b/ice.txt\n@@ -1 +1 @@\n-old\n+icehistory\n",
    }),
  );
  using _turn = answerRpc(ORCHESTRATION_V2_WS_METHODS.getTurnDiff, getTurn);
  using _status = answerRpc(WS_METHODS.subscribeVcsStatus, () =>
    Stream.make({
      _tag: "snapshot",
      remote: null,
      local: {
        isRepo: false,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: null,
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
      },
    }).pipe(Stream.concat(Stream.never)),
  );
  await using screen = await renderActiveThread(thread);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await page.getByRole("button", { name: "Toggle right panel", exact: true }).click();
  const diff = page.getByRole("button", { name: /^Diff/ });
  await expect.element(diff).toBeEnabled();
  await diff.click();
  await expect.element(screen.getByText("Latest turn", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("ice.txt", { exact: true })).toBeVisible();
  const expand = screen.getByRole("button", { name: "Expand ice.txt" });
  if (expand.query()) await expand.click();
  await expect.element(screen.getByText("icehistory", { exact: true })).toBeVisible();
  expect(getTurn).toHaveBeenCalledWith(
    expect.objectContaining({ threadId: thread.id, fromTurnCount: 0, toTurnCount: 1 }),
  );
});
