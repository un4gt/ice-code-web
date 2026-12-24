import "../../index.css";
import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { useSharedEnvironmentDirectory } from "../../environments/primary/sharedSession";
import { environmentSession } from "../../state/session";
import { UsagePage } from "./UsagePage";

const sidebar = vi.hoisted(() => ({
  scope: vi.fn<() => string | null>(),
  shared: vi.fn(),
  read: vi.fn(),
  single: vi.fn<() => boolean>(),
  diagnostics: vi.fn<() => boolean>(),
}));

vi.mock("../sidebar/EnvironmentSwitcher", () => ({
  useEnvironmentSwitcher: () =>
    sidebar.shared() === null
      ? null
      : { scope: sidebar.scope(), current: { environmentId: "wsl" } },
  useSidebarSharedEnvironments: () => {
    const session = sidebar.shared();
    const directory = useSharedEnvironmentDirectory(session === null);
    return session === null ? directory : { session };
  },
}));
vi.mock("./usagePagePreferences", () => ({
  readUsagePagePreferences: () => ({
    metric: sidebar.single() ? "limits" : "tokens",
    windowDays: 7,
  }),
  saveUsagePagePreferences: vi.fn(),
}));
vi.mock(import("~/state/primaryEnvironment"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  return { ...actual, primaryEnvironmentIdAtom: Atom.make(EnvironmentId.make("local")) };
});
vi.mock(import("~/state/presentation"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  const presentations = new Map(
    [
      ["local", "Windows", "connected"],
      ["wsl", "WSL · Ubuntu", "connected"],
      ["offline", "Laptop", "offline"],
      ["denied", "Restricted", "connected"],
    ].map(([id, label, phase]) => [
      id,
      { entry: { target: { label } }, connection: { phase }, serverConfig: null },
    ]),
  );
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: Atom.make(() =>
        sidebar.single() ? new Map([["local", presentations.get("local")]]) : presentations,
      ) as never,
      presentationsWithProvidersAtom: Atom.make(presentations) as never,
    },
  };
});
vi.mock(import("~/state/session"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const actual = await original();
  const session = Atom.family((id: string) =>
    Atom.make(() =>
      AsyncResult.success({
        authenticated: true,
        permissions:
          id === "denied" || !sidebar.diagnostics() ? ["orchestration:read"] : ["diagnostics:read"],
      }),
    ),
  );
  return {
    ...actual,
    environmentSession: { ...actual.environmentSession, sessionStateAtom: session as never },
  };
});
vi.mock(import("~/state/server"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const actual = await original();
  const filter = Atom.make(undefined);
  const summary = Atom.family((id: string) => Atom.make(AsyncResult.success(summaryFor([id]))));
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      usageModelFilterAtom: () => filter,
      usageSummary: (({ environmentId }: { environmentId: string }) => {
        sidebar.read(environmentId);
        return summary(environmentId);
      }) as never,
    },
  };
});

function summaryFor(homes: string[], input?: UsageSummaryInput): UsageSummary {
  const day = input?.sinceDay ?? UsageDay.make("2026-08-07");
  const path = (id: string) => (id === "debian" ? "/other" : "/codex");
  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: input ? "2026-08-06T00:00:00Z" : "2026-08-07T00:00:00Z",
    sinceDay: day,
    untilDay: input?.untilDay ?? day,
    timeZone: input?.timeZone ?? "UTC",
    sources: homes.map((id) => ({
      fingerprint: { provider: "codex", hostId: id, resolvedHomePath: path(id), volumeId: id },
      status: "ok",
      distinctSessions: 1,
      message: null,
      scannedFiles: 1,
      skippedFiles: 0,
      malformedRecords: 0,
    })),
    buckets: homes.map((id) => ({
      day,
      provider: "codex",
      model: "model",
      sourcePath: path(id),
      totals: {
        uncachedInputTokens: id === "wsl" ? 200 : id === "debian" ? 400 : 100,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      costUsd: id === "wsl" ? 2 : 1,
      costSource: "modelPriced",
      cacheSavingsUsd: 0,
      records: 1,
      unpricedRecords: 0,
      sessions: 1,
    })),
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 1 },
    scanDurationMs: 1,
  };
}

function setup(scope: string | null) {
  sidebar.read.mockClear();
  sidebar.single.mockReturnValue(false);
  sidebar.diagnostics.mockReturnValue(true);
  sidebar.scope.mockReturnValue(scope);
  sidebar.shared.mockReturnValue({
    activeEnvironmentId: "local",
    environments: [
      { id: "local", label: "Windows", online: true },
      { id: "wsl", label: "WSL · Ubuntu", online: true },
      { id: "remote", label: "Remote", online: false },
    ],
  });
  const registry = AtomRegistry.make();
  return {
    registry,
    page: (key?: string) => (
      <RegistryContext value={registry}>
        <UsagePage key={key} />
      </RegistryContext>
    ),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

describe("Usage environment selection", () => {
  it("shows the host's actual name when All contains only one environment", async () => {
    using test = setup(null);
    sidebar.single.mockReturnValue(true);
    sidebar.shared.mockReturnValue({
      activeEnvironmentId: "local",
      environments: [{ id: "local", label: "WSL · Fedora", online: true }],
    });
    await using _screen = await render(test.page());
    await expect.element(page.getByRole("button", { name: "WSL · Fedora" })).toBeVisible();
    expect(page.getByRole("button", { name: /All environments/ }).elements()).toHaveLength(0);
  });

  it("follows the active shared host and refreshes an offline destination without switching the browser session", async () => {
    using test = setup(null);
    sidebar.single.mockReturnValue(true);
    sidebar.shared.mockReturnValue(null);
    let online = false;
    const posts: string[] = [];
    using _fetch = vi.spyOn(window, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url), window.location.href).pathname;
      if (init?.method === "POST") posts.push(path);
      if (path === "/api/auth/environments")
        return Response.json({
          activeEnvironmentId: "local",
          environments: [
            { id: "local", label: "WSL · Fedora", online: true },
            { id: "remote", label: "Cloud", online },
          ],
        });
      if (path === "/api/auth/environments/remote/usage")
        return Response.json(summaryFor(["debian"]));
      return new Response(null, { status: 404 });
    });
    await using _screen = await render(test.page());
    await page.getByRole("button", { name: "WSL · Fedora" }).click();
    await page.getByRole("menuitemcheckbox", { name: /Cloud/ }).click();
    await page.getByRole("menuitemcheckbox", { name: /Fedora/ }).click();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Cloud: Offline")).toBeVisible();
    expect(posts).toEqual([]);
    online = true;
    await page.getByRole("button", { name: "Refresh limits" }).click();
    const table = page.getByRole("table", { name: "Usage by environment" });
    await expect
      .element(table.getByRole("row", { name: /Cloud/ }).getByRole("cell", { name: "400" }))
      .toBeVisible();
    expect(posts).toEqual(["/api/auth/environments/remote/usage"]);
  });

  it("starts in the sidebar scope and keeps changes inside Usage until it closes", async () => {
    using test = setup("wsl");
    await using screen = await render(test.page());
    const wsl = page.getByRole("button", { name: "WSL · Ubuntu" });
    await expect.element(wsl).toBeVisible();
    expect(new Set(sidebar.read.mock.calls.flat())).toEqual(new Set(["wsl"]));
    await wsl.click();
    await page.getByRole("menuitemcheckbox", { name: "All environments" }).click();
    await userEvent.keyboard("{Escape}");
    const contributions = page.getByRole("table", { name: "Usage by environment" });
    await expect
      .element(contributions.getByRole("row", { name: /Windows/ }).getByText("$1.00"))
      .toBeVisible();
    await expect
      .element(contributions.getByRole("row", { name: /WSL/ }).getByText("$2.00"))
      .toBeVisible();
    await expect
      .element(
        contributions
          .getByRole("row", { name: /Restricted/ })
          .getByText("Requires diagnostics:read"),
      )
      .toBeVisible();
    await expect
      .element(contributions.getByRole("row", { name: /Laptop/ }).getByText("Offline"))
      .toBeVisible();
    await expect
      .element(contributions.getByRole("row", { name: /Remote/ }).getByText("Offline"))
      .toBeVisible();
    expect(new Set(sidebar.read.mock.calls.flat())).toEqual(new Set(["wsl", "local"]));
    await screen.rerender(test.page("reopened"));
    await expect.element(wsl).toBeVisible();
  });

  it("keeps All even with an active WSL thread and counts each environment once", async () => {
    using test = setup(null);
    await using _screen = await render(test.page());
    await expect.element(page.getByRole("button", { name: /All environments/ })).toBeVisible();
    const contributions = page.getByRole("table", { name: "Usage by environment" });
    await expect
      .element(contributions.getByRole("row", { name: /WSL/ }).getByRole("cell", { name: "200" }))
      .toBeVisible();
    await expect
      .element(
        contributions.getByRole("row", { name: /Totals/ }).getByRole("cell", { name: "300" }),
      )
      .toBeVisible();
  });

  it("reads shared-only environments with the browser grant, and deduplicates their sources with direct connections", async () => {
    using test = setup(null);
    sidebar.shared.mockReturnValue({
      activeEnvironmentId: "local",
      environments: [
        { id: "local", label: "Windows", online: true },
        { id: "wsl", label: "WSL · Ubuntu", online: true },
        { id: "shared", label: "WSL · Debian", online: true },
        { id: "remote", label: "Remote", online: true },
        { id: "unreachable", label: "Unreachable", online: true },
      ],
    });
    const requests: string[] = [];
    using _fetch = vi.spyOn(window, "fetch").mockImplementation(async (url, init) => {
      if (init?.method !== "POST") return new Response(null, { status: 404 });
      const path = new URL(String(url), window.location.href).pathname;
      requests.push(path);
      if (path === "/api/auth/environments/remote/usage")
        return new Response(null, { status: 403 });
      if (path === "/api/auth/environments/unreachable/usage")
        return new Response(null, { status: 503 });
      return Response.json(summaryFor(["local", "debian"], JSON.parse(String(init.body))));
    });
    await using _screen = await render(test.page());
    const table = page.getByRole("table", { name: "Usage by environment" });
    const debian = table.getByRole("row", { name: /Debian/ });
    await expect.element(debian.getByRole("cell", { name: "400" })).toBeVisible();
    await expect.element(debian.getByText("Shared sources counted once")).toBeVisible();
    await expect
      .element(table.getByRole("row", { name: /Totals/ }).getByRole("cell", { name: "700" }))
      .toBeVisible();
    await expect
      .element(table.getByRole("row", { name: /Remote/ }).getByText("Requires diagnostics:read"))
      .toBeVisible();
    await expect
      .element(table.getByRole("row", { name: /Unreachable/ }).getByText("Offline"))
      .toBeVisible();
    expect(requests.sort()).toEqual([
      "/api/auth/environments/remote/usage",
      "/api/auth/environments/shared/usage",
      "/api/auth/environments/unreachable/usage",
    ]);
  });

  it("refreshes a shared-only selection and drops previous and late answers on revocation", async () => {
    using test = setup("shared");
    sidebar.shared.mockReturnValue({
      activeEnvironmentId: "local",
      environments: [
        { id: "local", label: "Windows", online: true },
        { id: "shared", label: "WSL · Debian", online: true },
      ],
    });
    const pending = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const requests: RequestInit[] = [];
    using _fetch = vi.spyOn(window, "fetch").mockImplementation(async (url, init) => {
      if (init?.method !== "POST" || !String(url).endsWith("/api/auth/environments/shared/usage"))
        return new Response(null, { status: 404 });
      requests.push(init);
      if (requests.length === 1) return Response.json(summaryFor(["debian"]));
      started.resolve();
      return pending.promise;
    });
    await using _screen = await render(test.page());
    const tokens = page.getByRole("definition").getByText("400", { exact: true }).first();
    await expect.element(tokens).toBeVisible();
    expect(requests[0]).toMatchObject({ credentials: "same-origin", method: "POST" });
    expect(JSON.parse(String(requests[0]?.body))).toMatchObject({
      sinceDay: expect.any(String),
      untilDay: expect.any(String),
      timeZone: expect.any(String),
      awaitRefresh: true,
    });
    const refresh = page.getByRole("button", { name: "Refresh usage" });
    await refresh.click();
    await started.promise;
    await act(() => {
      sidebar.diagnostics.mockReturnValue(false);
      test.registry.refresh(environmentSession.sessionStateAtom(EnvironmentId.make("local")));
    });
    const denied = page.getByText("WSL · Debian: Requires diagnostics:read");
    await expect.element(denied).toBeVisible();
    expect(tokens.elements()).toHaveLength(0);
    pending.resolve(Response.json(summaryFor(["debian"])));
    await expect.element(refresh).toHaveAttribute("aria-busy", "false");
    await expect.element(refresh).toBeDisabled();
    await expect.element(denied).toBeVisible();
    expect(tokens.elements()).toHaveLength(0);
    expect(requests).toHaveLength(2);
    expect(sidebar.read).not.toHaveBeenCalled();
  });
});
