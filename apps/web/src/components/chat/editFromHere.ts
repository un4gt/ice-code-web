import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-react";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { m } from "~/i18n/messages";
import {
  asKnownContextRecord,
  previewAnnotationFromRecord,
  resolveUserMessageContext,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
} from "~/lib/composerContextRecords";
import {
  collectInlineContextIds,
  formatInlineContextReference,
  removeInlineContextReference,
} from "~/lib/composerContextReferences";
import { elementContextToPreviewAnnotation } from "~/lib/elementContext";
import { randomUUID } from "~/lib/utils";
import { readPreparedConnection } from "~/state/session";
import { isFileAttachment, isImageAttachment, type ChatMessage } from "~/types";
import { prepareRevertedMessageAttachments } from "../ChatView.logic";
import { fileAttachmentCapabilityBlockReason } from "./composerAttachmentFiles";

function unrestorableAttachment() {
  return new Error(m(msg("This message has an attachment that cannot be restored.")));
}

export async function prepareEditFromHereDraft(input: {
  message: ChatMessage;
  target: ScopedThreadRef;
  maxFileAttachmentBytes: number | null;
  createAssetUrl: Parameters<typeof prepareRevertedMessageAttachments>[0]["createAssetUrl"];
}) {
  const { message, target } = input;
  const attachments = message.attachments ?? [];
  if (
    attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS ||
    attachments.some(
      (attachment) =>
        (attachment.type !== "image" && attachment.type !== "file") ||
        ("downloadable" in attachment && attachment.downloadable === false) ||
        (attachment.type === "image" &&
          !isProviderSendTurnSupportedImageMimeType(attachment.mimeType)),
    )
  ) {
    throw unrestorableAttachment();
  }
  const reason = fileAttachmentCapabilityBlockReason({
    files: attachments.filter((attachment) => attachment.type === "file"),
    attachmentUploadsCapabilityKnown: true,
    supportsAttachmentUploads: true,
    maxFileAttachmentBytes: input.maxFileAttachmentBytes,
  });
  if (reason) throw new Error(reason);
  const connection = readPreparedConnection(target.environmentId);
  if (!connection) throw new Error(m(msg("The environment is not connected.")));
  const files = await prepareRevertedMessageAttachments({
    message,
    environmentId: target.environmentId,
    httpBaseUrl: connection.httpBaseUrl,
    createAssetUrl: input.createAssetUrl,
  });
  return buildEditFromHereDraft(message, files, target);
}

// Finish validation before thread.fork. Only a successful fork owns a draft and preview URLs.
export function buildEditFromHereDraft(
  message: Pick<ChatMessage, "text" | "context" | "attachments">,
  files: readonly File[],
  target: ScopedThreadRef,
) {
  const resolved = resolveUserMessageContext(message);
  const text = stripAttachmentOnlyBootstrapPrompt(resolved.text);
  const records = collectInlineContextIds(text).map((id) => {
    const record = asKnownContextRecord(resolved.recordsById.get(id));
    if (!record)
      throw new Error(m(msg("This message contains a reference that cannot be restored.")));
    return record;
  });
  const reply = records.find((record) => record.kind === "response");
  const terminalContexts = records
    .filter((record) => record.kind === "terminal")
    .map((record) => terminalContextDraftFromRecord(record, target.threadId));
  const reviewComments = records
    .filter((record) => record.kind === "review-comment")
    .map(reviewCommentFromRecord);
  const rewritten = new Map<string, string>();
  const screenshotIds = new Map<string, string>();
  const annotations = records.flatMap((record) => {
    if (record.kind !== "preview-annotation" && record.kind !== "element") return [];
    const annotation =
      record.kind === "element"
        ? elementContextToPreviewAnnotation(record, randomUUID(), new Date().toISOString())
        : previewAnnotationFromRecord(record);
    if (record.kind === "preview-annotation" && record.screenshotContextId) {
      screenshotIds.set(record.screenshotContextId, annotation.id);
    }
    rewritten.set(
      record.contextId,
      formatInlineContextReference({
        kind: "preview-annotation",
        contextId: toKindScopedComposerContextId("preview-annotation", annotation.id),
        label: record.label,
      }),
    );
    return [annotation];
  });
  const attachments = message.attachments ?? [];
  const localIds = attachments.map(() => randomUUID());
  for (const contextId of new Set([
    ...records.map((record) => record.contextId),
    ...screenshotIds.keys(),
  ])) {
    const record = asKnownContextRecord(resolved.recordsById.get(contextId));
    if (record?.kind !== "file" && record?.kind !== "image") {
      if (screenshotIds.has(contextId)) throw unrestorableAttachment();
      continue;
    }
    const index = attachments.findIndex(
      (attachment) => attachment.id === record.attachmentId && attachment.type === record.kind,
    );
    if (index < 0) throw unrestorableAttachment();
    const id = screenshotIds.get(contextId) ?? localIds[index]!;
    localIds[index] = id;
    rewritten.set(
      contextId,
      formatInlineContextReference({
        kind: record.kind,
        contextId: toKindScopedComposerContextId(record.kind, id),
        label: record.label,
      }),
    );
  }
  const images: Omit<ComposerImageAttachment, "previewUrl">[] = [];
  const restoredFiles: ComposerFileAttachment[] = [];
  attachments.forEach((original, index) => {
    const file = files[index];
    if (!file || file.size !== original.sizeBytes) throw unrestorableAttachment();
    const base = {
      file,
      id: localIds[index]!,
      name: original.name,
      mimeType: original.mimeType,
      sizeBytes: file.size,
    };
    if (original.type === "image" && isImageAttachment(original)) {
      images.push({
        ...base,
        type: "image",
        ...(original.source ? { source: original.source } : {}),
      });
    } else if (original.type === "file") {
      restoredFiles.push({
        ...base,
        type: "file",
        ...(isFileAttachment(original) && original.source ? { source: original.source } : {}),
      });
    } else throw unrestorableAttachment();
  });
  const body = reply ? removeInlineContextReference(text, reply.contextId).prompt : text;
  const prompt = replaceComposerContextReferences(
    body,
    (ref) => rewritten.get(ref.contextId) ?? body.slice(ref.start, ref.end),
  );
  return () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(target, prompt);
    store.setThreadContexts(
      target,
      records.filter((record) => record.kind === "thread"),
    );
    store.setEnvironmentContexts(
      target,
      records.filter((record) => record.kind === "environment"),
    );
    store.setTerminalContexts(target, terminalContexts);
    store.setReviewComments(target, reviewComments);
    store.setPreviewAnnotations(target, annotations);
    if (reply) store.setReplyTo(target, reply);
    store.addImages(
      target,
      images.map((image) => ({ ...image, previewUrl: URL.createObjectURL(image.file) })),
      { allowDuplicates: true },
    );
    store.addFiles(target, restoredFiles, { allowDuplicates: true, appendReference: false });
  };
}
