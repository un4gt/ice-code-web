import {
  ChatAttachmentId,
  EnvironmentId,
  MessageId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { expect, it } from "vite-plus/test";
import { useComposerDraftStore } from "~/composerDraftStore";
import {
  attachmentContextRecord,
  environmentContextRecord,
  fileContextReference,
  imageContextReference,
  responseContextRecord,
  reviewCommentContextRecord,
  terminalContextRecord,
} from "~/lib/composerContextRecords";
import { formatInlineContextReference as chip } from "~/lib/composerContextReferences";
import { buildEditFromHereDraft } from "./editFromHere";

it("restores only the selected prompt with its mentions, original snapshots, reply and rebound attachments after the fork succeeds", () => {
  const environmentId = EnvironmentId.make("remote");
  const threadId = ThreadId.make("source");
  const target = scopeThreadRef(environmentId, ThreadId.make("target"));
  const thread = threadContextRecord({ environmentId, threadId }, "Thread");
  const machine = environmentContextRecord(environmentId, "Remote");
  const removed = environmentContextRecord(EnvironmentId.make("deleted"), "Removed");
  const terminal = terminalContextRecord({
    threadId,
    id: "build",
    createdAt: "2026-01-01T00:00:00Z",
    terminalId: "1",
    terminalLabel: "Build",
    lineStart: 3,
    lineEnd: 3,
    text: "original stdout",
  });
  const review = reviewCommentContextRecord({
    id: "review",
    sectionId: "diff",
    sectionTitle: "Review",
    filePath: "a.ts",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "+1",
    text: "Keep this",
    diff: "+original line",
  });
  const reply = responseContextRecord({
    citation: {
      version: 1,
      environmentId,
      threadId,
      messageId: MessageId.make("answer"),
      text: "Done.",
      start: 0,
      end: 5,
      prefix: "",
      suffix: "",
    },
    itemId: TurnItemId.make("item"),
    subagents: [],
  });
  const image = {
    type: "image" as const,
    id: ChatAttachmentId.make("uploaded-image"),
    name: "a.png",
    sizeBytes: 5,
    mimeType: "image/png",
  };
  const file = {
    type: "file" as const,
    id: ChatAttachmentId.make("uploaded-file"),
    name: "a.txt",
    sizeBytes: 4,
    mimeType: "text/plain",
  };
  const imageRecord = attachmentContextRecord({ attachment: image, attachmentId: image.id });
  const fileRecord = attachmentContextRecord({ attachment: file, attachmentId: file.id });
  const prefix =
    [thread, machine, terminal, review].map(chip).join(" ") +
    "\n[quote](t3-citation:original) @a.ts";
  const restore = buildEditFromHereDraft(
    {
      text: [chip(reply), prefix, chip(fileRecord), chip(imageRecord)].join(" "),
      attachments: [image, file],
      context: {
        version: 1,
        records: [thread, machine, removed, review, terminal, reply, fileRecord, imageRecord],
      },
    },
    [
      new File(["image"], image.name, { type: image.mimeType }),
      new File(["file"], file.name, { type: file.mimeType }),
    ],
    target,
  );
  const draft = () => useComposerDraftStore.getState().getComposerDraft(target);
  expect(draft()).toBeNull();
  restore();
  const restored = draft()!;
  expect(restored).toMatchObject({
    threadContexts: [thread],
    environmentContexts: [machine],
    replyTo: reply,
    reviewComments: [{ text: review.text, diff: review.diff }],
    terminalContexts: [{ threadId: target.threadId, text: terminal.text }],
    images: [{ name: image.name }],
    files: [{ name: file.name }],
  });
  expect(restored.images[0]!.id).not.toBe(image.id);
  expect(restored.files[0]!.id).not.toBe(file.id);
  expect(restored.prompt).toBe(
    [
      prefix,
      chip(fileContextReference(restored.files[0]!)),
      chip(imageContextReference(restored.images[0]!)),
    ].join(" "),
  );
  useComposerDraftStore.getState().clearComposerContent(target);
});
