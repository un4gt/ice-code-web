import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Atom, AsyncResult } from "effect/reactivity";
import { appAtomRegistry } from "../rpc/atomRegistry";

import {
  composerFileNeedsReattach,
  DraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../composerDraftStore";

const mocks = vi.hoisted(() => ({
  connectionStateAtom: vi.fn(),
  createAssetUrl: vi.fn(),
  executeAtomQuery: vi.fn(),
  runAtomCommand: vi.fn(),
  readEnvironmentScope: vi.fn(),
  readPreparedConnection: vi.fn(),
  settledEffect: (
    Effect: typeof import("effect/Effect"),
    settle: () => Promise<{
      readonly _tag: string;
      readonly value?: unknown;
      readonly error?: object;
    }>,
  ) =>
    Effect.promise(settle).pipe(
      Effect.flatMap((result) =>
        result._tag === "Success" ? Effect.succeed(result.value) : Effect.fail(result.error),
      ),
    ),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const Effect = await import("effect/Effect");
  return {
    awaitAtomResult: (...args: ReadonlyArray<unknown>) =>
      mocks.settledEffect(Effect, () => mocks.executeAtomQuery(...args)),
    runAtomCommand: mocks.runAtomCommand,
    squashAtomCommandFailure: (result: { readonly error: unknown }) => result.error,
  };
});

vi.mock("../rpc/atomRegistry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});

vi.mock("../connection/catalog", () => ({
  environmentCatalog: { stateAtom: mocks.connectionStateAtom },
}));

vi.mock("../state/assets", () => ({
  assetEnvironment: { createUrl: mocks.createAssetUrl },
}));

vi.mock("../state/session", () => ({
  readEnvironmentScope: mocks.readEnvironmentScope,
  readPreparedConnection: mocks.readPreparedConnection,
}));

import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  refreshExpiredAttachmentUploads,
  releaseAttachmentUpload,
  releaseDraftAttachment,
  releaseDraftAttachments,
  releasePersistedAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "./attachmentUploadQueue";

type ProgressListener = (event: {
  readonly lengthComputable: boolean;
  readonly loaded: number;
  readonly total: number;
}) => void;

class TestXmlHttpRequest {
  static requests: TestXmlHttpRequest[] = [];
  static nextSend = Promise.withResolvers<TestXmlHttpRequest>();

  status = 0;
  responseText = "";
  timeout = 0;
  withCredentials = false;
  body: File | null = null;
  method: string | null = null;
  url!: URL;
  readonly headers = new Map<string, string>();
  readonly listeners = new Map<string, () => void>();
  progressListener: ProgressListener | null = null;

  readonly upload = {
    addEventListener: (_event: string, listener: ProgressListener) => {
      this.progressListener = listener;
    },
  };

  open(method: string, url: string): void {
    this.method = method;
    this.url = new URL(url);
  }

  setRequestHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }

  addEventListener(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  send(file: File): void {
    this.body = file;
    TestXmlHttpRequest.requests.push(this);
    TestXmlHttpRequest.nextSend.resolve(this);
    TestXmlHttpRequest.nextSend = Promise.withResolvers<TestXmlHttpRequest>();
  }

  readonly abort = vi.fn(() => {
    this.listeners.get("abort")?.();
  });

  progress(loaded: number, total: number): void {
    this.progressListener?.({ lengthComputable: true, loaded, total });
  }

  complete(id: string): void {
    this.respond(200, JSON.stringify({ id }));
  }

  respond(status: number, body: string): void {
    this.status = status;
    this.responseText = body;
    this.listeners.get("load")?.();
  }
}

const firstEnvironment = EnvironmentId.make("environment-1");
const secondEnvironment = EnvironmentId.make("environment-2");

function makeImage(id: string): ComposerImageAttachment {
  const file = new File([new Uint8Array([1, 2, 3])], `${id}.png`, { type: "image/png" });
  return {
    type: "image",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: `blob:${id}`,
    file,
  };
}

function makeFile(id: string): ComposerFileAttachment {
  const file = new File([new Uint8Array([1, 2, 3])], `${id}.pdf`, {
    type: "application/pdf",
  });
  return {
    type: "file",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
}

const connectionStates = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(AsyncResult.success({ phase: "connected" })),
);

function setConnected(environmentId: EnvironmentId, connected: boolean) {
  appAtomRegistry.set(
    connectionStates(environmentId),
    AsyncResult.success({ phase: connected ? "connected" : "backoff" }),
  );
}

describe("attachmentUploadQueue", () => {
  beforeEach(() => {
    mocks.connectionStateAtom.mockImplementation(connectionStates);
    setConnected(firstEnvironment, true);
    setConnected(secondEnvironment, true);
    TestXmlHttpRequest.requests = [];
    TestXmlHttpRequest.nextSend = Promise.withResolvers<TestXmlHttpRequest>();
    mocks.createAssetUrl.mockReset();
    mocks.createAssetUrl.mockImplementation((target: unknown) => target);
    mocks.executeAtomQuery.mockReset();
    mocks.executeAtomQuery.mockResolvedValue({ _tag: "Success", value: {} });
    mocks.runAtomCommand.mockReset();
    mocks.readEnvironmentScope.mockReset().mockReturnValue(true);
    mocks.readPreparedConnection.mockReset();
    mocks.readPreparedConnection.mockImplementation((environmentId: EnvironmentId) => ({
      httpBaseUrl: `https://${environmentId}.test/`,
      httpAuthorization:
        environmentId === secondEnvironment ? { _tag: "Bearer", token: "test-token" } : null,
    }));
    vi.stubGlobal("XMLHttpRequest", TestXmlHttpRequest);
  });

  afterEach(() => {
    for (const imageId of Object.keys(useAttachmentUploadStore.getState().uploadsByImageId)) {
      releaseAttachmentUpload(imageId);
    }
    vi.unstubAllGlobals();
    expect(mocks.runAtomCommand).not.toHaveBeenCalled();
  });

  it("reuploads an expired image while retaining other ready images", async () => {
    const images = [makeImage("first"), makeImage("second")].map((image) => ({
      ...image,
      name: "image.png",
    }));
    for (const image of images) startAttachmentUpload({ environmentId: firstEnvironment, image });
    const initial = awaitAttachmentUploads(images.map((image) => image.id));
    TestXmlHttpRequest.requests[0]!.complete("pending-test-1");
    TestXmlHttpRequest.requests[1]!.complete("pending-test-2");
    await initial;
    mocks.executeAtomQuery.mockImplementation(
      async (_registry, target: { input: { resource: { attachmentId: string } } }) =>
        target.input.resource.attachmentId === "pending-test-1"
          ? { _tag: "Failure", error: { _tag: "AssetAttachmentNotFoundError" } }
          : { _tag: "Success", value: {} },
    );
    const sent = TestXmlHttpRequest.nextSend.promise;
    const refreshing = refreshExpiredAttachmentUploads({ environmentId: firstEnvironment, images });
    const replacement = await Promise.race([sent, refreshing]);
    assert(
      replacement instanceof TestXmlHttpRequest,
      "Refresh settled before reuploading the image",
    );
    expect(replacement.body).toBe(images[0]!.file);
    replacement.complete("pending-test-3");
    await refreshing;
    expect(
      getUploadedAttachments({ environmentId: firstEnvironment, images })?.map((image) => image.id),
    ).toEqual(["pending-test-3", "pending-test-2"]);
    expect(TestXmlHttpRequest.requests).toHaveLength(3);
  });

  it("reuploads local file bytes after its persisted upload is known to be missing", async () => {
    const file = {
      ...makeFile("expired-saved-file"),
      uploadedAttachmentId: "pending-expired",
      uploadEnvironmentId: firstEnvironment,
    };
    useAttachmentUploadStore.setState({
      uploadsByImageId: {
        [file.id]: {
          status: "ready",
          environmentId: firstEnvironment,
          attachmentId: "pending-expired",
        },
      },
    });
    mocks.executeAtomQuery
      .mockResolvedValueOnce({
        _tag: "Failure",
        error: { _tag: "AssetAttachmentNotFoundError" },
      })
      .mockResolvedValue({ _tag: "Failure", error: new Error("Connection interrupted") });
    const sent = TestXmlHttpRequest.nextSend.promise;
    const refresh = refreshExpiredAttachmentUploads({
      environmentId: firstEnvironment,
      images: [file],
    });
    const request = await Promise.race([sent, refresh]);
    assert(request instanceof TestXmlHttpRequest, "Refresh settled before reuploading the file");
    expect(TestXmlHttpRequest.requests).toHaveLength(1);
    expect(request.body).toBe(file.file);
    expect(Object.fromEntries(request.url.searchParams)).toEqual({
      name: "expired-saved-file.pdf",
      mimeType: "application/pdf",
      sizeBytes: "3",
      type: "file",
    });
    request.complete("pending-environment-1-expired-saved-file.pdf");
    await refresh;
    expect(mocks.executeAtomQuery).toHaveBeenCalledTimes(1);
    expect(
      getUploadedAttachments({ environmentId: firstEnvironment, images: [file] }),
    ).toMatchObject([{ id: "pending-environment-1-expired-saved-file.pdf" }]);
  });

  it.each([false, true])(
    "retains the original reference until release after verification fails (retry: %s)",
    async (retry) => {
      const image = makeImage("connection-failure");
      const original = {
        status: "ready" as const,
        environmentId: firstEnvironment,
        attachmentId: "pending-original",
      };
      useAttachmentUploadStore.setState({ uploadsByImageId: { [image.id]: original } });
      mocks.executeAtomQuery.mockRejectedValueOnce(new Error("offline"));
      await refreshExpiredAttachmentUploads({ environmentId: firstEnvironment, images: [image] });
      expect(readAttachmentUpload(image.id)).toMatchObject({
        status: "failed",
        reason: "Uploaded attachment could not be verified. Retry when the server reconnects.",
        previous: original,
      });
      expect(
        getUploadedAttachments({ environmentId: firstEnvironment, images: [image] }),
      ).toBeNull();
      expect(TestXmlHttpRequest.requests).toHaveLength(0);
      if (retry) {
        retryAttachmentUpload({ environmentId: firstEnvironment, image });
        expect(readAttachmentUpload(image.id)).toEqual(original);
      }
      releaseAttachmentUpload(image.id);
      expect(readAttachmentUpload(image.id)).toBeUndefined();
      expect(TestXmlHttpRequest.requests).toHaveLength(0);
    },
  );

  it("reuploads local bytes for a connection without read permission", async () => {
    const image = makeImage("operate-only");
    useAttachmentUploadStore.setState({
      uploadsByImageId: {
        [image.id]: {
          status: "ready",
          environmentId: firstEnvironment,
          attachmentId: "pending-original",
        },
      },
    });
    mocks.readEnvironmentScope.mockImplementation(
      (_environmentId, scope) => scope !== "orchestration:read",
    );
    const refresh = refreshExpiredAttachmentUploads({
      environmentId: firstEnvironment,
      images: [image],
    });
    expect(TestXmlHttpRequest.requests).toHaveLength(1);
    expect(TestXmlHttpRequest.requests[0]!.body).toBe(image.file);
    TestXmlHttpRequest.requests[0]!.complete("pending-environment-1-operate-only.png");
    await refresh;
    expect(readAttachmentUpload(image.id)).toMatchObject({
      status: "ready",
      attachmentId: "pending-environment-1-operate-only.png",
    });
    expect(mocks.executeAtomQuery).not.toHaveBeenCalled();
  });

  it("does not resurrect an image removed while its upload is being checked", async () => {
    const image = makeImage("removed-during-verification");
    useAttachmentUploadStore.setState({
      uploadsByImageId: {
        [image.id]: {
          status: "ready",
          environmentId: firstEnvironment,
          attachmentId: "pending-original",
        },
      },
    });
    const verification = Promise.withResolvers<unknown>();
    mocks.executeAtomQuery.mockReturnValueOnce(verification.promise);
    const refresh = refreshExpiredAttachmentUploads({
      environmentId: firstEnvironment,
      images: [image],
    });
    expect(mocks.executeAtomQuery).toHaveBeenCalledTimes(1);
    releaseAttachmentUpload(image.id);
    verification.resolve({ _tag: "Failure", error: { _tag: "AssetAttachmentNotFoundError" } });
    await refresh;
    expect(readAttachmentUpload(image.id)).toBeUndefined();
    expect(TestXmlHttpRequest.requests).toHaveLength(0);
  });

  it("keeps an attachment local until its own environment grants write access", async () => {
    const image = makeImage("permission-gain");
    mocks.readEnvironmentScope.mockImplementation(
      (environmentId) => environmentId === firstEnvironment,
    );

    startAttachmentUpload({ environmentId: secondEnvironment, image });
    expect(mocks.readPreparedConnection).not.toHaveBeenCalled();
    expect(TestXmlHttpRequest.requests).toHaveLength(0);
    expect(readAttachmentUpload(image.id)).toBeUndefined();
    expect(image.file).not.toBeNull();

    mocks.readEnvironmentScope.mockReturnValue(true);
    startAttachmentUpload({ environmentId: secondEnvironment, image });
    const settled = awaitAttachmentUploads([image.id]);
    expect(TestXmlHttpRequest.requests).toHaveLength(1);
    const request = TestXmlHttpRequest.requests[0]!;
    expect(request.url.origin).toBe("https://environment-2.test");
    expect(request.headers.get("Authorization")).toBe("Bearer test-token");
    expect(request.body).toBe(image.file);
    request.complete("granted-upload");
    await settled;

    expect(readAttachmentUpload(image.id)).toMatchObject({
      status: "ready",
      environmentId: secondEnvironment,
      attachmentId: "granted-upload",
    });
  });

  it("does not transfer bytes or retry when access is revoked during verification", async () => {
    const image = {
      ...makeFile("revoke-before-bytes"),
      uploadedAttachmentId: "pending-revoked",
      uploadEnvironmentId: firstEnvironment,
    };
    const verification = Promise.withResolvers<unknown>();
    mocks.executeAtomQuery.mockReturnValueOnce(verification.promise);
    startAttachmentUpload({ environmentId: firstEnvironment, image });
    const settled = awaitAttachmentUploads([image.id]);
    expect(mocks.executeAtomQuery).toHaveBeenCalledTimes(1);
    mocks.readEnvironmentScope.mockImplementation(
      (_environmentId, scope) => scope !== "orchestration:operate",
    );
    verification.resolve({ _tag: "Failure", error: { _tag: "AssetAttachmentNotFoundError" } });
    await settled;

    expect(TestXmlHttpRequest.requests).toHaveLength(0);
    const failed = readAttachmentUpload(image.id);
    expect(failed).toMatchObject({
      status: "failed",
      environmentId: firstEnvironment,
      reason: "This connection cannot upload attachments.",
    });
    expect(failed).not.toHaveProperty("attachmentId");
    retryAttachmentUpload({ environmentId: firstEnvironment, image });
    expect(readAttachmentUpload(image.id)).toBe(failed);
    expect(mocks.executeAtomQuery).toHaveBeenCalledTimes(1);
    releaseAttachmentUpload(image.id);
    expect(readAttachmentUpload(image.id)).toBeUndefined();
    expect(TestXmlHttpRequest.requests).toHaveLength(0);
  });

  it("only releases a persisted upload matching both its environment and attachment id", () => {
    const id = "local-file";
    const original = {
      status: "ready" as const,
      environmentId: firstEnvironment,
      attachmentId: "persisted-file",
    };
    useAttachmentUploadStore.setState({ uploadsByImageId: { [id]: original } });
    const other = { id, environmentId: secondEnvironment, attachmentId: original.attachmentId };
    mocks.readEnvironmentScope.mockImplementation(
      (environmentId) => environmentId === firstEnvironment,
    );
    releasePersistedAttachmentUpload(other);
    expect(readAttachmentUpload(id)).toEqual(original);

    mocks.readEnvironmentScope.mockReturnValue(true);
    releasePersistedAttachmentUpload(other);
    expect(readAttachmentUpload(id)).toEqual(original);
    releasePersistedAttachmentUpload({
      id,
      environmentId: firstEnvironment,
      attachmentId: "stale-id",
    });
    expect(readAttachmentUpload(id)).toEqual(original);
    releasePersistedAttachmentUpload({
      id,
      environmentId: firstEnvironment,
      attachmentId: original.attachmentId,
    });
    expect(readAttachmentUpload(id)).toBeUndefined();
    expect(TestXmlHttpRequest.requests).toHaveLength(0);
  });

  it("uploads images immediately and sends attachment references", async () => {
    const image = {
      ...makeImage("image-1"),
      source: {
        kind: "snap-shot" as const,
        capturedAt: "2026-08-24T11:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Tests",
      },
    };
    startAttachmentUpload({ environmentId: firstEnvironment, image });
    expect(TestXmlHttpRequest.requests).toHaveLength(1);

    const request = TestXmlHttpRequest.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url.origin).toBe("https://environment-1.test");
    expect(request.url.pathname).toBe("/api/orchestration/attachments");
    expect(Object.fromEntries(request.url.searchParams)).toEqual({
      name: "image-1.png",
      mimeType: "image/png",
      sizeBytes: "3",
      type: "image",
    });
    expect(request.withCredentials).toBe(true);
    expect(request.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(request.headers.has("Authorization")).toBe(false);
    expect(request.body).toBe(image.file);
    request.progress(1, 3);
    expect(readAttachmentUpload(image.id)).toMatchObject({ status: "uploading", progress: 1 / 3 });

    const settled = awaitAttachmentUploads([image.id]);
    request.complete("server-image-id");
    await settled;

    expect(getUploadedAttachments({ environmentId: firstEnvironment, images: [image] })).toEqual([
      {
        type: "image",
        id: "server-image-id",
        name: "image-1.png",
        mimeType: "image/png",
        sizeBytes: 3,
        source: {
          kind: "snap-shot",
          capturedAt: "2026-08-24T11:00:00.000Z",
          appName: "Terminal",
          windowTitle: "Tests",
        },
      },
    ]);

    releaseDraftAttachments([image]);
    expect(readAttachmentUpload(image.id)).toBeUndefined();
    expect(getUploadedAttachments({ environmentId: firstEnvironment, images: [image] })).toBeNull();
    expect(TestXmlHttpRequest.requests).toHaveLength(1);
  });

  it.each([
    [403, '{"id":"forbidden"}', "Upload rejected (403)"],
    [413, '{"id":"too-large"}', "Upload rejected (413)"],
    [204, "", "Upload returned an invalid response"],
    [200, "not JSON", "Upload returned an invalid response"],
    [200, "{}", "Upload returned an invalid response"],
    [200, '{"id":"  "}', "Upload returned an invalid response"],
    [200, '{"id":42}', "Upload returned an invalid response"],
  ] as const)(
    "rejects HTTP %i %s and only uses the id from a successful retry",
    async (status, body, reason) => {
      const image = makeImage("retry");
      const upload = { environmentId: firstEnvironment, image };
      const target = { environmentId: firstEnvironment, images: [image] };
      startAttachmentUpload(upload);
      const attempt = awaitAttachmentUploads([image.id]);
      TestXmlHttpRequest.requests[0]!.respond(status, body);
      await attempt;

      const failed = readAttachmentUpload(image.id);
      expect(failed).toMatchObject({ status: "failed", environmentId: firstEnvironment, reason });
      expect(failed).not.toHaveProperty("attachmentId");
      expect(getUploadedAttachments(target)).toBeNull();
      startAttachmentUpload(upload);
      expect(TestXmlHttpRequest.requests).toHaveLength(1);
      expect(readAttachmentUpload(image.id)).toBe(failed);

      retryAttachmentUpload(upload);
      expect(TestXmlHttpRequest.requests).toHaveLength(2);
      const retry = awaitAttachmentUploads([image.id]);
      expect(TestXmlHttpRequest.requests[1]!.body).toBe(image.file);
      TestXmlHttpRequest.requests[1]!.complete("retried-id");
      await retry;
      expect(getUploadedAttachments(target)).toMatchObject([{ id: "retried-id" }]);
    },
  );

  it("persists a background completion's ids to the draft with no composer mounted", async () => {
    const draftId = DraftId.make("draft-background-upload");
    const file = makeFile("background");
    const draftStore = useComposerDraftStore.getState();
    draftStore.addFiles(draftId, [file]);
    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      const settled = awaitAttachmentUploads([file.id]);
      TestXmlHttpRequest.requests[0]!.complete("pending-environment-1-background.pdf");
      await settled;

      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: file.id,
          uploadedAttachmentId: "pending-environment-1-background.pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("stamps a file that lands in a draft after its upload finished", async () => {
    const draftId = DraftId.make("draft-restored-upload");
    const file = makeFile("restored");
    try {
      startAttachmentUpload({ environmentId: firstEnvironment, image: file, draftTarget: draftId });
      const settled = awaitAttachmentUploads([file.id]);
      TestXmlHttpRequest.requests[0]!.complete("pending-environment-1-restored.pdf");
      await settled;

      useComposerDraftStore.getState().addFiles(draftId, [file]);
      startAttachmentUpload({ environmentId: firstEnvironment, image: file, draftTarget: draftId });

      expect(TestXmlHttpRequest.requests).toHaveLength(1);
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: file.id,
          uploadedAttachmentId: "pending-environment-1-restored.pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("turns an expired persisted file into a marker that a re-pick can replace", async () => {
    const draftId = DraftId.make("draft-expired-upload");
    const file: ComposerFileAttachment = {
      ...makeFile("expired"),
      file: null,
      uploadedAttachmentId: "pending-expired-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    mocks.executeAtomQuery.mockResolvedValueOnce({
      _tag: "Failure",
      error: { _tag: "AssetAttachmentNotFoundError" },
    });
    useComposerDraftStore.getState().addFiles(draftId, [file]);

    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);

      const marker = useComposerDraftStore.getState().getComposerDraft(draftId)?.files[0];
      expect(readAttachmentUpload(file.id)).toBeUndefined();
      expect(marker?.uploadedAttachmentId).toBeUndefined();
      expect(marker?.uploadEnvironmentId).toBeUndefined();
      expect(marker && composerFileNeedsReattach(marker)).toBe(true);
      expect(TestXmlHttpRequest.requests).toHaveLength(0);

      const replacementBytes = new File([new Uint8Array([1, 2, 3])], file.name, {
        type: file.mimeType,
      });
      const replacement: ComposerFileAttachment = {
        type: "file",
        id: "expired-repicked",
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        file: replacementBytes,
      };
      useComposerDraftStore.getState().addFiles(draftId, [replacement]);
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        { id: replacement.id, file: replacementBytes },
      ]);

      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: replacement,
        draftTarget: draftId,
      });
      const settled = awaitAttachmentUploads([replacement.id]);
      expect(TestXmlHttpRequest.requests[0]!.body).toBe(replacementBytes);
      TestXmlHttpRequest.requests[0]!.complete("pending-environment-1-expired.pdf");
      await settled;

      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: replacement.id,
          uploadedAttachmentId: "pending-environment-1-expired.pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
      expect(TestXmlHttpRequest.requests).toHaveLength(1);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("ignores a late verification result when a persisted file's draft is discarded", async () => {
    const file: ComposerFileAttachment = {
      ...makeFile("checking"),
      file: null,
      uploadedAttachmentId: "pending-checking-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    const verification = Promise.withResolvers<unknown>();
    mocks.executeAtomQuery.mockReturnValueOnce(verification.promise);

    startAttachmentUpload({ environmentId: firstEnvironment, image: file });
    const settled = awaitAttachmentUploads([file.id]);
    expect(mocks.executeAtomQuery).toHaveBeenCalledTimes(1);
    expect(readAttachmentUpload(file.id)?.status).toBe("uploading");
    releaseDraftAttachment(file);
    expect(readAttachmentUpload(file.id)).toBeUndefined();
    verification.resolve({ _tag: "Success", value: {} });
    await settled;

    expect(readAttachmentUpload(file.id)).toBeUndefined();
    expect(getUploadedAttachments({ environmentId: firstEnvironment, images: [file] })).toBeNull();
    expect(TestXmlHttpRequest.requests).toHaveLength(0);
  });

  it("keeps the persisted upload when retrying after a transient verification failure", async () => {
    const draftId = DraftId.make("draft-transient-verification");
    const file: ComposerFileAttachment = {
      ...makeFile("flaky"),
      file: null,
      uploadedAttachmentId: "pending-flaky-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    mocks.executeAtomQuery.mockResolvedValueOnce({
      _tag: "Failure",
      error: new Error("socket closed"),
    });
    useComposerDraftStore.getState().addFiles(draftId, [file]);

    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);
      expect(readAttachmentUpload(file.id)).toMatchObject({
        status: "failed",
        reason: "Uploaded file could not be verified. Retry when the server reconnects.",
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          uploadedAttachmentId: "pending-flaky-pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);

      retryAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);

      expect(readAttachmentUpload(file.id)).toEqual({
        status: "ready",
        environmentId: firstEnvironment,
        attachmentId: "pending-flaky-pdf",
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          uploadedAttachmentId: "pending-flaky-pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
      expect(mocks.executeAtomQuery).toHaveBeenCalledTimes(2);
      expect(TestXmlHttpRequest.requests).toHaveLength(0);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("routes a live persisted upload through the queue release exactly once", async () => {
    const file: ComposerFileAttachment = {
      ...makeFile("live"),
      file: null,
      uploadedAttachmentId: "pending-live-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    startAttachmentUpload({ environmentId: firstEnvironment, image: file });
    await awaitAttachmentUploads([file.id]);
    expect(readAttachmentUpload(file.id)).toEqual({
      status: "ready",
      environmentId: firstEnvironment,
      attachmentId: "pending-live-pdf",
    });

    const released = vi.fn();
    const unsubscribe = useAttachmentUploadStore.subscribe((state, previous) => {
      if (previous.uploadsByImageId[file.id] && !state.uploadsByImageId[file.id]) released();
    });
    try {
      releaseDraftAttachment(file);
      expect(readAttachmentUpload(file.id)).toBeUndefined();
      releaseDraftAttachment(file);
      expect(released).toHaveBeenCalledTimes(1);
      expect(TestXmlHttpRequest.requests).toHaveLength(0);
    } finally {
      unsubscribe();
    }
  });

  it("aborts a removed image's upload and ignores late progress and completion", async () => {
    const image = makeImage("image-cancelled");
    startAttachmentUpload({ environmentId: firstEnvironment, image });
    const settled = awaitAttachmentUploads([image.id]);
    const request = TestXmlHttpRequest.requests[0]!;
    expect(request.body).toBe(image.file);
    releaseAttachmentUpload(image.id);
    await settled;

    expect(request.abort).toHaveBeenCalledTimes(1);
    expect(readAttachmentUpload(image.id)).toBeUndefined();
    request.progress(2, 3);
    request.complete("cancelled-id");
    expect(readAttachmentUpload(image.id)).toBeUndefined();
    expect(getUploadedAttachments({ environmentId: firstEnvironment, images: [image] })).toBeNull();
    expect(TestXmlHttpRequest.requests).toHaveLength(1);
  });

  it.each(["image", "file"] as const)(
    "restores the previous environment after a replacement upload fails: %s",
    async (kind) => {
      const draftId = DraftId.make("draft-environment-roundtrip");
      const store = useComposerDraftStore.getState();
      const image = kind === "image" ? makeImage("image-move") : makeFile("file-move");
      const moveDraftTo = (environmentId: EnvironmentId) => {
        store.setProjectDraftThreadId(
          { environmentId, projectId: ProjectId.make("project") },
          draftId,
        );
        startAttachmentUpload({ environmentId, image, draftTarget: draftId });
      };
      try {
        if (image.type === "file") store.addFiles(draftId, [image]);
        moveDraftTo(firstEnvironment);
        const attachmentId = `pending-environment-1-${image.name}`;
        let settled = awaitAttachmentUploads([image.id]);
        TestXmlHttpRequest.requests[0]!.complete(attachmentId);
        await settled;

        moveDraftTo(secondEnvironment);
        settled = awaitAttachmentUploads([image.id]);
        TestXmlHttpRequest.requests[1]!.respond(500, "Upload failed");
        await settled;
        expect(readAttachmentUpload(image.id)).toMatchObject({
          status: "failed",
          environmentId: secondEnvironment,
          reason: "Upload rejected (500)",
          previous: { status: "ready", environmentId: firstEnvironment, attachmentId },
        });
        expect(
          getUploadedAttachments({ environmentId: secondEnvironment, images: [image] }),
        ).toBeNull();

        moveDraftTo(firstEnvironment);
        expect(TestXmlHttpRequest.requests).toHaveLength(2);
        expect(readAttachmentUpload(image.id)).toMatchObject({
          status: "ready",
          environmentId: firstEnvironment,
          attachmentId,
        });
        if (image.type === "file") {
          expect(store.getComposerDraft(draftId)?.files).toMatchObject([
            {
              id: image.id,
              uploadedAttachmentId: attachmentId,
              uploadEnvironmentId: firstEnvironment,
            },
          ]);
        }
      } finally {
        store.clearDraftThread(draftId);
      }
    },
  );

  it("does not let stalled uploads block another environment", async () => {
    const images = ["image-a", "image-b", "image-c", "image-d"].map(makeImage);
    for (const image of images) {
      startAttachmentUpload({ environmentId: firstEnvironment, image });
    }
    const otherEnvironmentImage = makeImage("image-other");
    startAttachmentUpload({ environmentId: secondEnvironment, image: otherEnvironmentImage });

    const requests = TestXmlHttpRequest.requests;
    expect(requests).toHaveLength(4);
    for (const [index, request] of requests.slice(0, 3).entries()) {
      expect(request.url.origin).toBe("https://environment-1.test");
      expect(request.body).toBe(images[index]!.file);
    }
    const otherRequest = requests[3]!;
    expect(otherRequest.url.origin).toBe("https://environment-2.test");
    expect(otherRequest.body).toBe(otherEnvironmentImage.file);
    const otherSettled = awaitAttachmentUploads([otherEnvironmentImage.id]);
    otherRequest.complete("other-id");
    await otherSettled;
    expect(
      getUploadedAttachments({ environmentId: secondEnvironment, images: [otherEnvironmentImage] }),
    ).toMatchObject([{ id: "other-id" }]);
    expect(requests).toHaveLength(4);

    const settled = awaitAttachmentUploads(images.map((image) => image.id));
    const sent = TestXmlHttpRequest.nextSend.promise;
    requests[0]!.complete("first-id");
    const fourth = await sent;
    expect(requests).toHaveLength(5);
    expect(fourth.url.origin).toBe("https://environment-1.test");
    expect(fourth.body).toBe(images[3]!.file);
    requests[1]!.complete("second-id");
    requests[2]!.complete("third-id");
    fourth.complete("fourth-id");
    await settled;
    expect(
      getUploadedAttachments({ environmentId: firstEnvironment, images })?.map((image) => image.id),
    ).toEqual(["first-id", "second-id", "third-id", "fourth-id"]);
  });
});
