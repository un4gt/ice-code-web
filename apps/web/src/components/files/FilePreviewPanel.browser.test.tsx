import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import { EnvironmentId, ProjectId, ThreadId, type ProjectReadFileResult } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { StrictMode, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import appCss from "~/index.css?inline";
import { useComposerDraftStore } from "~/composerDraftStore";
import { isMacPlatform } from "~/lib/utils";
import {
  createWorkspaceFocusController,
  startWorkspaceFocus,
  workspaceAreaProps,
} from "~/lib/workspaceFocus";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  revision: "r1" as string | undefined,
  generation: 0,
  writeFile: vi.fn(),
  assetUrl: { _tag: "Loading" } as import("~/assets/assetUrls").AssetUrlState,
  mintUrl: vi.fn<() => Promise<string | null>>(),
  browserAssetMints: 0,
  openedBrowserUrls: [] as string[],
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, _command: unknown, request: unknown) =>
    state.writeFile(request)) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.writeFile) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => state.mintUrl,
  useAssetUrlState: () => state.assetUrl,
}));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  usePreviewAvailable: () => true,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("~/state/assets"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  // Like the real query family, a minted URL stays cached until the atom is refreshed.
  const createUrl = Atom.family((_key: string) =>
    Atom.make(
      Effect.sync(() => ({
        relativeUrl: `/api/assets/mint-${++state.browserAssetMints}/page.html`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      })),
    ).pipe(Atom.keepAlive),
  );
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: ((target: { input: { resource: { path: string } } }) =>
        createUrl(target.input.resource.path)) as never,
    },
  };
});
vi.mock(import("~/browser/openFileInPreview"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openFileInPreview: (async (input: Parameters<typeof actual.openFileInPreview>[0]) => {
      const result = await input.createAssetUrl({
        environmentId: input.threadRef.environmentId,
        input: {
          resource: {
            _tag: "workspace-file",
            threadId: input.threadRef.threadId,
            path: input.filePath,
          },
        },
      });
      if (result._tag === "Success") state.openedBrowserUrls.push(result.value.relativeUrl);
      return AsyncResult.success(undefined);
    }) as never,
  };
});
// The Word engine compiles a large WebAssembly bundle; these tests only need the URL it loads.
vi.mock(import("./OfficeFilePreview"), () => ({
  OfficeFilePreview: ({ src }: { src: string }) => <div data-testid="office-preview">{src}</div>,
}));
vi.mock(import("./FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
vi.mock(import("./FileBrowserPanel"), () => ({
  default: () => (
    <div role="tree">
      <button type="button" role="treeitem" data-item-path="src/">
        src
      </button>
      <button type="button" role="treeitem" data-item-path="server.ts">
        server.ts
      </button>
    </div>
  ),
}));
vi.mock(import("../DiffWorkerPoolProvider"), () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: () => ({
    data: state.file,
    error: null,
    isPending: false,
    readError: null,
    isNotFile: false,
    isFile: true,
    refresh: vi.fn(),
  }),
}));

vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const permission = Atom.make(true);
  const preview = Atom.family((_key: string) =>
    Atom.make(() => {
      const file = state.file;
      return file
        ? AsyncResult.success({
            text: file.contents,
            byteLen: file.byteLength,
            truncated: file.truncated,
            revision: state.revision,
          })
        : AsyncResult.initial();
    }),
  );
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      previewFile: (({ input }: { input: { path: string } }) =>
        preview(JSON.stringify([state.generation, input]))) as never,
      saveFile: { ...actual.projectEnvironment.saveFile, permissionAtom: () => permission },
    },
  };
});

import FilePreviewPanel from "./FilePreviewPanel";

const environmentId = EnvironmentId.make("markdown-preview-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
function setup() {
  const keys = ["t3code.fileExplorerOpen", "t3code.renderMarkdown"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  localStorage.setItem(keys[1]!, "true");
  state.file = null;
  state.generation++;
  state.revision = "r1";
  state.assetUrl = { _tag: "Loading" };
  state.openedBrowserUrls = [];
  let mints = 0;
  state.mintUrl.mockReset().mockImplementation(async () => `/assets/report.docx?mint=${++mints}`);
  state.writeFile.mockReset().mockResolvedValue(AsyncResult.success({ revision: "r2" }));
  return {
    [Symbol.dispose]() {
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function markdownPreview(truncated: boolean, contents = "- [ ] Keep the rest of this file\n") {
  state.file = {
    relativePath: "tasks.md",
    contents,
    byteLength: truncated ? 1_200_000 : contents.length,
    truncated,
  };
  return filePreview("tasks.md");
}

function filePreview(
  relativePath: string,
  workspaceMutationId: string | null = null,
  reveal?: { line: number; column: number; id: number },
  target = threadRef,
) {
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd={`/workspace-${state.generation}`}
      projectName="Project"
      projectId={ProjectId.make("project")}
      relativePath={relativePath}
      threadRef={target}
      composerDraftTarget={target}
      keybindings={[]}
      availableEditors={[]}
      openInShortcutEnabled={false}
      revealLine={reveal?.line ?? null}
      revealColumn={reveal?.column}
      revealRequestId={reveal?.id ?? 0}
      onOpenFile={vi.fn()}
      onNavigateFolder={vi.fn()}
      folderTrail={undefined}
      onPendingChange={vi.fn()}
      selectedFilePending={false}
      workspaceMutationId={workspaceMutationId}
    />
  );
}

function documentPreview(workspaceMutationId: string, fileRevision: string) {
  state.file = null;
  state.assetUrl = {
    _tag: "Success",
    url: "/assets/report.docx",
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision,
  };
  return filePreview("report.docx", workspaceMutationId);
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

describe("source file focus", () => {
  it.each([true, false])(
    "captures a multi-line comment before further edits (writable: %s)",
    async (writable) => {
      using _settings = setup();
      if (!writable) state.revision = undefined;
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      const store = useComposerDraftStore.getState();
      using _draft = { [Symbol.dispose]: () => store.clearComposerContent(threadRef) };
      const contents = "first\nsecond\nthird\n";
      state.file = {
        relativePath: "sample.txt",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      const view = (id: number) => (
        <div style={{ height: 420, display: "flex", flexDirection: "column" }}>
          {filePreview("sample.txt", null, { line: 1, column: 1, id })}
        </div>
      );
      await using screen = await render(view(1));
      if (writable) {
        await vi.waitFor(() => expect(deepActiveElement()?.matches("[data-content]")).toBe(true));
      }
      await vi.waitFor(() =>
        expect(
          screen.container
            .querySelector("diffs-container")
            ?.shadowRoot?.querySelector('[data-column-number="2"]'),
        ).toBeTruthy(),
      );
      const root = screen.container.querySelector("diffs-container")!.shadowRoot!;
      const frame = window.frameElement?.getBoundingClientRect();
      for (const [type, line] of [
        ["mousePressed", 1],
        ["mouseMoved", 2],
        ["mouseReleased", 2],
      ] as const) {
        const rect = root.querySelector(`[data-column-number="${line}"]`)!.getBoundingClientRect();
        await cdp().send("Input.dispatchMouseEvent", {
          type,
          x: rect.right - 6 + (frame?.left ?? 0),
          y: rect.top + rect.height / 2 + (frame?.top ?? 0),
          button: "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          clickCount: 1,
        });
      }
      const editor = screen.getByRole("textbox", { name: "Comment on lines L1 to L2" });
      await editor.fill("check this");
      await screen.getByRole("button", { name: "Comment", exact: true }).click();
      const comments = () => store.getComposerDraft(threadRef)?.reviewComments;
      expect(comments()).toMatchObject([
        { text: "check this", rangeLabel: "L1 to L2", diff: "first\nsecond" },
      ]);
      if (!writable) {
        expect(root.querySelector('[contenteditable="true"]')).toBeNull();
        expect(state.writeFile).not.toHaveBeenCalled();
        return;
      }
      await screen.rerender(view(2));
      await userEvent.keyboard("X");
      await vi.waitFor(() => expect(root.textContent).toContain("Xfirst"));
      expect(comments()).toMatchObject([
        { text: "check this", rangeLabel: "L1 to L2", diff: "first\nsecond" },
      ]);
    },
  );

  it("shows line numbers, moves the caret on repeat links and saves the full draft with Ctrl+S", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = "\uFEFFfirst\r\nsecond\r\n";
    state.file = { relativePath: "note.txt", contents, byteLength: 18, truncated: false };
    const view = (line: number, column: number, id: number) => (
      <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("note.txt", null, { line, column, id })}
      </div>
    );
    await using screen = await render(view(2, 3, 1));
    const root = () => screen.container.querySelector("diffs-container")?.shadowRoot;
    await vi.waitFor(() => expect(root()?.querySelector('[data-column-number="2"]')).toBeTruthy());
    await vi.waitFor(() => expect(deepActiveElement()?.matches("[data-content]")).toBe(true));
    await userEvent.keyboard("X");
    await vi.waitFor(() => expect(root()?.textContent).toContain("seXcond"));
    await screen.rerender(view(1, 2, 2));
    await vi.waitFor(() =>
      expect(root()?.querySelector('[data-line="1"][data-file-link-reveal]')).toBeTruthy(),
    );
    await userEvent.keyboard("Y");
    await screen.rerender(view(1, 2, 3));
    await userEvent.keyboard("Z");
    expect(state.writeFile).not.toHaveBeenCalled();
    await userEvent.keyboard("{Control>}s{/Control}");
    await vi.waitFor(() =>
      expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: {
          projectId: "project",
          threadId: "thread",
          path: "note.txt",
          expectedRevision: "r1",
          text: "\uFEFFfZYirst\r\nseXcond\r\n",
        },
      }),
    );
  });

  it("hands panel focus to the file's editor, which owns mod+f", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>
          {filePreview("server.ts", state.file ? "loaded" : null)}
        </div>
      </div>
    );
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    expect(deepActiveElement()?.matches("[data-file-content-focus]")).toBe(true);
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await screen.rerender(panel());
    await vi.waitFor(() =>
      expect(screen.container.querySelector("diffs-container")).not.toBeNull(),
    );
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("x");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("xconst server"));

    (deepActiveElement() as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));

    const findField = deepActiveElement() as HTMLInputElement;
    await userEvent.keyboard("server");
    findField.blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    const editor = deepActiveElement() as HTMLElement;
    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(editor.textContent).toContain("xabconst server"));
    expect(findField.value).toBe("server");
    editorHasFocus();
  });

  it("focuses the editor when a file row is clicked or activated with Enter", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await using screen = await render(
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")} style={{ width: 900 }}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>,
    );
    using _focus = {
      [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never),
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    // The explorer measures its parent row; a wrapper without a box would cap it at the minimum.
    await expect
      .element(screen.getByRole("separator", { name: "Resize file explorer" }))
      .toHaveAttribute("aria-valuemax", "560");
    const folderRow = screen.getByRole("treeitem", { name: "src" });
    const fileRow = screen.getByRole("treeitem", { name: "server.ts" });

    (folderRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(folderRow.element());

    await userEvent.click(fileRow);
    await vi.waitFor(editorHasFocus);

    (fileRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(editorHasFocus);
  });
});

describe("source file scroll", () => {
  it("reveals the requested column on a virtualized read-only row and repeats on the same tab", async () => {
    using _settings = setup();
    state.revision = undefined;
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = "0123456789\n".repeat(600);
    state.file = {
      relativePath: "data.txt",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const view = (column: number, id: number) => (
      <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("data.txt", null, { line: 512, column, id })}
      </div>
    );
    await using screen = await render(view(2, 1));
    const target = () =>
      screen.container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>('[data-line="512"][data-file-link-reveal]');
    await vi.waitFor(() => expect(target()?.dataset.fileLinkColumn).toBe("2"));
    const first = target()!.style.getPropertyValue("--file-column-x");
    await screen.rerender(view(7, 2));
    await vi.waitFor(() => expect(target()?.dataset.fileLinkColumn).toBe("7"));
    expect(parseFloat(target()!.style.getPropertyValue("--file-column-x"))).toBeGreaterThan(
      parseFloat(first),
    );
    expect(screen.getByRole("button", { name: "Save file" }).query()).toBeNull();
  });

  it("returns a file tab to where it was scrolled after another file was shown", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const sourceFile = (relativePath: string, lines: number) => {
      const contents = Array.from({ length: lines }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      // The app mounts under StrictMode, whose remount must not wipe the saved offset.
      return (
        <StrictMode>
          <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
            {filePreview(relativePath)}
          </div>
        </StrictMode>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(sourceFile("a.ts", 2000));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
    scroller()!.scrollTop = 4200;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));

    await screen.rerender(sourceFile("b.ts", 1500));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(0));
    await screen.rerender(sourceFile("a.ts", 2000));

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
  });

  it.each([
    {
      label: "keeps a downward drag whose anchor stays mounted across a window shift",
      startLine: 65,
      initialScrollLine: 65,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps a downward drag whose anchor unmounts on a window shift",
      startLine: 5,
      initialScrollLine: null,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps an upward drag whose anchor unmounts on a window shift",
      startLine: 385,
      initialScrollLine: 385,
      direction: "up" as const,
      targetFirstMounted: 201,
      expectedIncludedLine: 290,
    },
  ])(
    "$label",
    async ({
      startLine,
      initialScrollLine,
      direction,
      targetFirstMounted,
      expectedIncludedLine,
    }) => {
      using _settings = setup();
      localStorage.setItem("t3code.renderMarkdown", "false");
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["markdown"] });

      const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1} markdown content`);
      const contents = `${lines.join("\n")}\n`;
      state.file = {
        relativePath: "notes.md",
        contents,
        byteLength: contents.length,
        truncated: false,
      };

      await using screen = await render(
        <div style={{ width: 560, height: 400, display: "flex", flexDirection: "column" }}>
          {filePreview("notes.md")}
        </div>,
      );

      const shadowRoot = () => screen.container.querySelector("diffs-container")?.shadowRoot;
      const rows = () => shadowRoot()?.querySelectorAll<HTMLElement>("[data-line]") ?? [];
      await vi.waitFor(() =>
        expect(
          shadowRoot()?.querySelector('[data-content][contenteditable="true"]'),
        ).not.toBeNull(),
      );

      const scroller = screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
      if (initialScrollLine !== null) {
        if (direction === "up") {
          await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(5000));
          scroller.scrollTop = scroller.scrollHeight;
          await vi.waitFor(() =>
            expect(
              [...rows()].some((row) => row.getAttribute("data-line") === String(startLine)),
            ).toBe(true),
          );
        }
        const target = [...rows()].find(
          (row) => row.getAttribute("data-line") === String(initialScrollLine),
        );
        expect(target).toBeDefined();
        target!.scrollIntoView({ block: direction === "up" ? "end" : "start" });
        await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
      }

      const startRow = [...rows()].find(
        (row) => row.getAttribute("data-line") === String(startLine),
      );
      expect(startRow).toBeDefined();
      const startRect = startRow!.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const nearEdgeY = direction === "down" ? scrollerRect.bottom - 5 : scrollerRect.top + 5;
      const outsideEdgeY = direction === "down" ? scrollerRect.bottom + 60 : scrollerRect.top - 60;
      const frame = window.frameElement?.getBoundingClientRect();
      const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
        cdp().send("Input.dispatchMouseEvent", {
          type,
          // Chromium can hit different carets on press and drag at fractional glyph boundaries.
          x: Math.round(x + (frame?.left ?? 0)),
          y: Math.round(y + (frame?.top ?? 0)),
          button: "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          clickCount: 1,
        });

      const startX = direction === "up" ? startRect.left + 140 : startRect.left + 2;
      // The editor records the drag anchor on the press's selectionchange; drag only after it.
      const anchored = new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
      await mouse("mousePressed", startX, startRect.top + 5);
      await anchored;
      try {
        const anchor = document
          .getSelection()!
          .getComposedRanges({ shadowRoots: [shadowRoot()!] })[0]!;
        expect(startRow!.contains(anchor.startContainer)).toBe(true);
        await mouse("mouseMoved", startRect.left + 80, nearEdgeY);
        await mouse("mouseMoved", startRect.left + 80, outsideEdgeY);
        await vi.waitFor(() => {
          const firstMounted = Number(rows()[0]?.getAttribute("data-line"));
          if (direction === "down") {
            expect(firstMounted).toBeGreaterThanOrEqual(targetFirstMounted);
          } else {
            expect(firstMounted).toBeLessThanOrEqual(targetFirstMounted);
          }
        });
      } finally {
        await mouse("mouseReleased", startRect.left + 80, outsideEdgeY);
      }

      const overlayRanges = shadowRoot()!.querySelectorAll("[data-selection-range]");
      expect(overlayRanges.length).toBeGreaterThan(0);

      const clipboardData = new DataTransfer();
      const contentEl = shadowRoot()!.querySelector("[data-content]")!;
      const handled = !contentEl.dispatchEvent(
        new ClipboardEvent("copy", {
          clipboardData,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(handled).toBe(true);
      const copied = clipboardData.getData("text/plain");
      expect(copied).toContain(`line ${startLine} `);
      expect(copied).toContain(`line ${expectedIncludedLine} markdown content`);
      expect(contents).toContain(copied);
    },
  );

  it("scrolls a find match below many wrapped lines into view", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const wrapped = "wrap ".repeat(60);
    const lines = Array.from({ length: 800 }, (_, i) => `const line${i} = "${wrapped}";`);
    lines.push(
      "const needle = 1;",
      ...Array.from({ length: 40 }, (_, i) => `const tail${i} = ${i};`),
    );
    const contents = lines.join("\n");
    state.file = {
      relativePath: "wrapped.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using _screen = await render(
      <div style={{ width: 500, height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("wrapped.ts")}
      </div>,
    );
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(20_000));
    const shadowRows = () =>
      [...document.querySelectorAll("*")].flatMap((host) =>
        host.shadowRoot ? [...host.shadowRoot.querySelectorAll<HTMLElement>("[data-line]")] : [],
      );
    await userEvent.click(shadowRows().find((row) => row.getAttribute("data-line") === "1")!);
    await vi.waitFor(() => expect(deepActiveElement()?.matches("[data-content]")).toBe(true));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));
    await userEvent.keyboard("needle{Enter}");

    const visibleLines = () => {
      const viewport = scroller()!.getBoundingClientRect();
      return shadowRows()
        .filter((row) => {
          const box = row.getBoundingClientRect();
          return box.height > 0 && box.top >= viewport.top && box.bottom <= viewport.bottom;
        })
        .map((row) => Number(row.getAttribute("data-line")));
    };
    await vi.waitFor(() => expect(visibleLines()).toContain(801));
  });
});

describe("rendered Markdown task saves", () => {
  it("keeps a complete preview without a revision read-only", async () => {
    using _settings = setup();
    state.revision = undefined;
    await using screen = await render(markdownPreview(false));
    await expect.element(screen.getByRole("checkbox")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save file" }).query()).toBeNull();
  });

  it("retains drafts across file switches and conflicts until a confirmed discard", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(false));
    await userEvent.click(screen.getByRole("checkbox"));
    await screen.rerender(filePreview("report.docx"));
    expect(state.writeFile).not.toHaveBeenCalled();
    await screen.rerender(
      filePreview("tasks.md", null, undefined, {
        environmentId,
        threadId: ThreadId.make("other-worktree"),
      }),
    );
    await expect.element(screen.getByRole("checkbox")).not.toBeChecked();
    await expect.element(screen.getByRole("button", { name: "Save file" })).toBeDisabled();
    await screen.rerender(markdownPreview(false));
    await expect.element(screen.getByRole("checkbox")).toBeChecked();
    state.writeFile.mockImplementationOnce(async () => {
      state.revision = "external";
      return AsyncResult.failure(Cause.die("File changed on disk"));
    });
    const save = screen.getByRole("button", { name: "Save file" });
    await userEvent.click(save);
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[role="alert"]')?.textContent).toContain(
        "File changed on disk",
      ),
    );
    await expect.element(save).toBeDisabled();
    await expect.element(screen.getByRole("checkbox")).toBeChecked();
    using _confirm = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const discard = screen.getByRole("button", { name: "Discard changes" });
    await userEvent.click(discard);
    await expect.element(screen.getByRole("checkbox")).toBeChecked();
    await userEvent.click(discard);
    await expect.element(screen.getByRole("checkbox")).not.toBeChecked();
    expect(state.writeFile).toHaveBeenCalledOnce();
  });

  it("compares a preserved draft and requires review again if the disk changes before replacement", async () => {
    using _settings = setup();
    using _confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const draft = "- [x] Keep the rest of this file\n";
    state.writeFile.mockImplementationOnce(async () => {
      state.revision = "disk-b";
      state.file = { ...state.file!, contents: "second version\n" };
      return AsyncResult.failure(Cause.die("File changed on disk"));
    });
    await using screen = await render(markdownPreview(false));
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Save file" }));
    const compare = screen.getByRole("button", { name: "Compare with disk" });
    await userEvent.click(compare);
    const disk = screen.getByRole("region", { name: "On disk" });
    await expect.element(disk.getByText("second version")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Copy draft" }));
    expect(copy).toHaveBeenCalledWith(draft);

    state.revision = "disk-c";
    state.file = { ...state.file!, contents: "third version\n" };
    const replace = screen.getByRole("button", { name: "Replace disk version" });
    await userEvent.click(replace);
    await expect.element(compare).toBeVisible();
    await expect
      .element(
        screen
          .getByRole("alert")
          .getByText("Review the latest version before saving. Your draft is kept.", {
            exact: true,
          }),
      )
      .toBeVisible();
    expect(state.writeFile).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByRole("button", { name: "Save file" })).toBeDisabled();
    await userEvent.click(compare);
    await expect.element(disk.getByText("third version")).toBeVisible();
    await userEvent.click(replace);
    expect(state.writeFile).toHaveBeenCalledTimes(2);
    expect(state.writeFile).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        projectId: "project",
        threadId: "thread",
        path: "tasks.md",
        expectedRevision: "disk-c",
        text: draft,
      },
    });
  });

  it("keeps edits made during a save and uses the acknowledged revision on the next save", async () => {
    using _settings = setup();
    const reply = Promise.withResolvers<AsyncResult.AsyncResult<{ revision: string }>>();
    state.writeFile.mockReturnValueOnce(reply.promise);
    await using screen = await render(markdownPreview(false));
    const save = screen.getByRole("button", { name: "Save file" });
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(save);
    await expect.element(save).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox"));
    state.revision = "r2";
    state.file = { ...state.file!, contents: "- [x] Keep the rest of this file\n" };
    await act(async () => reply.resolve(AsyncResult.success({ revision: "r2" })));
    await expect.element(screen.getByRole("checkbox")).not.toBeChecked();
    await userEvent.click(save);
    expect(state.writeFile).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        projectId: "project",
        threadId: "thread",
        path: "tasks.md",
        expectedRevision: "r2",
        text: "- [ ] Keep the rest of this file\n",
      },
    });
  });

  it("keeps a truncated read read-only without queuing a replacement", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(true));
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(true);
    expect(checkbox.readOnly).toBe(true);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(checkbox.checked).toBe(false);
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it("keeps task edits as a draft until the user saves a versioned file", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(false));
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(false);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(state.writeFile).not.toHaveBeenCalled();
    await act(async () =>
      (screen.getByRole("button", { name: "Save file" }).element() as HTMLElement).click(),
    );
    expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        projectId: "project",
        threadId: "thread",
        path: "tasks.md",
        expectedRevision: "r1",
        text: "- [x] Keep the rest of this file\n",
      },
    });
  });
});

describe("workspace document previews", () => {
  it("keeps an unchanged document loaded when another workspace change lands", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    await screen.rerender(documentPreview("mutation-2", "revision-1"));

    expect(state.mintUrl, "an unchanged document re-minted its URL").toHaveBeenCalledOnce();
    expect(screen.container.contains(loaded), "an unchanged document was remounted").toBe(true);
  });

  it("keeps an unchanged document mounted while its revision check reloads", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    state.assetUrl = { _tag: "Loading" };
    await screen.rerender(filePreview("report.docx", "mutation-1"));
    await screen.rerender(documentPreview("mutation-1", "revision-1"));

    expect(
      state.mintUrl,
      "a reloading revision check re-minted the document URL",
    ).toHaveBeenCalledOnce();
    expect(
      screen.container.contains(loaded),
      "a reloading revision check remounted the document",
    ).toBe(true);
  });

  it("reloads the document when its URL can no longer be minted", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    state.assetUrl = { _tag: "Failure" };
    await screen.rerender(filePreview("report.docx", "mutation-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });

  it("loads the new bytes when the document itself changes", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

describe("open file in preview browser", () => {
  it("mints a fresh asset URL on every click so the browser cannot reuse cached bytes", async () => {
    using _settings = setup();
    state.file = {
      relativePath: "page.html",
      contents: "<h1>page</h1>",
      byteLength: 13,
      truncated: false,
    };
    await using screen = await render(filePreview("page.html"));
    const button = screen.getByRole("button", { name: "Open file in preview browser" });

    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(1));
    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(2));

    expect(state.openedBrowserUrls[1], "the second click reused the first signed URL").not.toBe(
      state.openedBrowserUrls[0],
    );
  });
});

describe("rendered Markdown select all", () => {
  it("selects only the rendered file, including after a task toggle", async () => {
    using _settings = setup();
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {markdownPreview(false, "- [ ] Task item\n\nRendered file body.\n")}
      </>,
    );
    const expectFileOnlySelection = async () => {
      await userEvent.keyboard(
        isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
      );
      const selection = window.getSelection()?.toString() ?? "";
      expect(selection).toContain("Rendered file body.");
      expect(selection).not.toContain("Transcript text from the chat thread.");
    };

    await userEvent.click(screen.getByText("Rendered file body."));
    await expectFileOnlySelection();
    // A toggled checkbox keeps focus on an input inside the preview.
    await userEvent.click(screen.getByRole("checkbox"));
    await expectFileOnlySelection();
  });
});
