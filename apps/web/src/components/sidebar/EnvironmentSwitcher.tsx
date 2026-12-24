import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  useSharedEnvironmentDirectory,
  selectSharedEnvironment,
} from "../../environments/primary/sharedSession";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import {
  ArrowLeftRightIcon,
  ChevronDownIcon,
  ChevronsUpDownIcon,
  LayersIcon,
  WifiOffIcon,
} from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { registerCommands } from "../../shortcuts/dispatcher";
import { useDelegatedUnderParent, useProjects, useQuietThreadShells } from "../../state/entities";
import {
  readEnvironment,
  useEnvironmentMachines,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";
import { buildThreadRouteParams, resolveActiveThreadRouteRef } from "../../threadRoutes";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { filterSidebarV2VisibleThreads } from "../Sidebar.logic";
import { useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { EnvironmentPicker, type EnvironmentMenu } from "./EnvironmentPicker";
import {
  environmentSegments,
  rememberEnvironment,
  summarizeEnvironment,
  type EnvironmentHistory,
  type EnvironmentSummary,
} from "./environmentSwitcher.logic";

const pinSchema = Schema.Array(Schema.String);
const emptyPins: readonly string[] = [];

function useEnvironmentNavigation(enabled: boolean) {
  const gt = useGT();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const machines = useEnvironmentMachines();
  const projects = useProjects();
  const threads = useQuietThreadShells();
  const delegated = useDelegatedUnderParent();
  const sessions = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  const draftId = shownTarget?.kind === "draft" ? shownTarget.draftId : null;
  const redirect = useComposerDraftStore((store) =>
    draftId ? store.getPromotedDraftRedirect(draftId) : null,
  );
  const draft = draftId ? (sessions[draftId] ?? null) : null;
  const route = resolveActiveThreadRouteRef(shownTarget, draft, redirect) ?? draft;
  const [history, setHistory] = useState<EnvironmentHistory>({
    current: null,
    previous: null,
    lastThread: new Map(),
  });
  if (route) {
    const next = rememberEnvironment(history, route.environmentId, route.threadId);
    if (next !== history) setHistory(next);
  }

  const [filtered, setFiltered] = useState(false);
  const [menu, setMenu] = useState<EnvironmentMenu | null>(null);
  const [pins, setPins] = useLocalStorage("ice:sidebar:pinned-environments", emptyPins, pinSchema);
  const newThread = useNewThreadHandler();
  const multiple = enabled && environments.length > 1;
  const visible = multiple ? filterSidebarV2VisibleThreads(threads, null, delegated) : [];
  const drafts = multiple
    ? Object.entries(sessions).map(([id, session]) => ({ ...session, draftId: DraftId.make(id) }))
    : [];
  const entries = multiple
    ? environments.map((environment) =>
        summarizeEnvironment(
          environment,
          history.lastThread.get(environment.environmentId),
          visible,
          drafts,
          projects,
        ),
      )
    : [];
  const current =
    entries.find((entry) => entry.environmentId === (history.current ?? primary)) ?? entries[0];
  const previous =
    entries.find((entry) => entry.environmentId === history.previous && entry !== current) ??
    entries.find((entry) => entry !== current);
  const scope = filtered ? (current?.environmentId ?? null) : null;

  const selectScope = (single: boolean) => {
    useThreadSelectionStore.getState().clearSelection();
    setFiltered(single);
    setMenu(null);
  };
  const create = (entry: EnvironmentSummary, project: EnvironmentSummary["projects"][number]) => {
    const id = entry.environmentId;
    if (
      project.environmentId !== id ||
      readEnvironment(id)?.connection.phase !== "connected" ||
      !readEnvironmentScope(id, AuthOrchestrationOperateScope)
    )
      return;
    selectScope(filtered || (menu?.kind === "new" && menu.environmentId !== undefined));
    if (isMobile) setOpenMobile(false);
    void newThread(scopeProjectRef(id, project.id), { environmentSelection: "manual" });
  };
  const jump = (entry: EnvironmentSummary) => {
    const target = entry.recent?.target;
    if (!target) {
      if (!entry.online) {
        toastManager.add({
          type: "info",
          title: gt("No cached threads for {name}", { name: entry.label }),
        });
        return;
      }
      setMenu({ kind: "new", environmentId: entry.environmentId });
      return;
    }
    selectScope(true);
    if (isMobile) setOpenMobile(false);
    if (target.kind === "draft") {
      void router.navigate({ to: "/draft/$draftId", params: { draftId: target.draftId } });
    } else {
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(target.threadRef),
      });
    }
  };
  const handleKey = useStableCallback((event: KeyboardEvent) => {
    if (
      !previous ||
      modalOpen ||
      event.isComposing ||
      event.keyCode === 229 ||
      !event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      isCommandPaletteOpen()
    )
      return false;
    const search = event.shiftKey && event.code === "KeyE";
    if (!search && (event.shiftKey || event.code !== "Backquote")) return false;
    if (
      !menu &&
      event.target instanceof Element &&
      event.target.closest(
        '[data-keybinding-capture], [role="alertdialog"], [role="dialog"]:not([data-slot="sheet-popup"])',
      )
    )
      return false;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) {
      if (search) setMenu(menu ? null : { kind: "switch" });
      else jump(previous);
    }
    return true;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register the shell shortcuts even while the sidebar is collapsed
  useEffect(() => {
    if (multiple)
      return registerCommands(
        {
          "chat.new": (event) => {
            if (
              modalOpen ||
              menu ||
              isCommandPaletteOpen() ||
              (event.target instanceof Element && event.target.closest('[role="dialog"]'))
            )
              return false;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) setMenu({ kind: "new" });
          },
        },
        { capture: true, onKeyDown: handleKey },
      );
  }, [multiple, handleKey, modalOpen, menu]);

  if (!current || !previous) return null;
  return {
    entries,
    current,
    previous,
    scope,
    pins,
    machines,
    menu,
    setMenu,
    jump,
    create,
    showAll: () => selectScope(false),
    togglePin: (id: EnvironmentId) =>
      setPins((old) => (old.includes(id) ? old.filter((pin) => pin !== id) : [id, ...old])),
  };
}

const Navigation = createContext<ReturnType<typeof useEnvironmentNavigation>>(null);
export const useEnvironmentSwitcher = () => useContext(Navigation);
const SharedEnvironments = createContext<ReturnType<typeof useSharedEnvironmentDirectory> | null>(
  null,
);
export const useSidebarSharedEnvironments = () => useContext(SharedEnvironments);

export function EnvironmentSwitcherProvider({
  children,
  enabled,
}: {
  children: ReactNode;
  enabled: boolean;
}) {
  const navigation = useEnvironmentNavigation(enabled);
  const primary = usePrimaryEnvironmentId();
  const shared = useSharedEnvironmentDirectory(enabled && primary !== null);
  return (
    <Navigation value={navigation}>
      <SharedEnvironments value={shared}>{children}</SharedEnvironments>
      {navigation?.menu && (
        <EnvironmentPicker
          key={navigation.menu.kind}
          navigation={navigation}
          menu={navigation.menu}
        />
      )}
    </Navigation>
  );
}

export function PreviousEnvironmentButton() {
  const gt = useGT();
  const navigation = useEnvironmentSwitcher();
  if (!navigation) return null;
  const label = gt("Switch back to {name}", { name: navigation.previous.label });
  return (
    <Tooltip>
      <TooltipTrigger
        aria-label={label}
        aria-keyshortcuts="Control+`"
        render={
          <button
            type="button"
            className="relative z-10 grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground [-webkit-app-region:no-drag]"
          />
        }
        onClick={() => navigation.jump(navigation.previous)}
      >
        <ArrowLeftRightIcon className="size-4" />
      </TooltipTrigger>
      <TooltipPopup side="bottom">{label + " (Ctrl + `)"}</TooltipPopup>
    </Tooltip>
  );
}

export function EnvironmentTitleButton() {
  const gt = useGT();
  const navigation = useEnvironmentSwitcher();
  if (!navigation) return null;
  const { current, machines, setMenu } = navigation;
  const label = gt("Switch environment");
  return (
    <Tooltip>
      <TooltipTrigger
        aria-label={label + " · " + current.label}
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+Shift+E"
        render={
          <button
            type="button"
            className="inline-flex h-7 min-w-0 max-w-[42%] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border/60 bg-muted/60 px-2 text-xs font-medium hover:bg-accent [-webkit-app-region:no-drag]"
          />
        }
        onClick={() => setMenu({ kind: "switch" })}
      >
        <EnvironmentMachineIcon
          aria-hidden
          className="size-3.5 shrink-0"
          kind={machines.get(current.environmentId) ?? "server"}
        />
        <span className="truncate">
          {current.label}
          {current.host && (
            <span className="hidden text-muted-foreground 2xl:inline"> · {current.host}</span>
          )}
        </span>
        {!current.online && (
          <WifiOffIcon
            aria-label={gt("Offline", { $context: "connection status" })}
            className="size-3.5 shrink-0 text-warning"
          />
        )}
        <ChevronsUpDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <kbd className="hidden shrink-0 text-3xs text-muted-foreground xl:block">{"Ctrl ⇧ E"}</kbd>
      </TooltipTrigger>
      <TooltipPopup side="bottom">
        {[current.label, current.host, label + " (Ctrl + Shift + E)"].filter(Boolean).join(" · ")}
      </TooltipPopup>
    </Tooltip>
  );
}

const segmentClass =
  "flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-md px-1 hover:bg-sidebar-row-hover aria-pressed:bg-sidebar-row-active aria-pressed:font-medium aria-pressed:text-sidebar-foreground";

function SharedEnvironmentSegments({ hideSingle = false }: { hideSingle?: boolean }) {
  const gt = useGT();
  const session = useSidebarSharedEnvironments()?.session;
  const [pending, setPending] = useState<string | null>(null);
  if (!session || session.environments.length === 0) return null;
  const { environments, activeEnvironmentId } = session;
  if (hideSingle && environments.length === 1) return null;
  const current = environments.find((entry) => entry.id === activeEnvironmentId);
  if (!current) return null;
  const select = async (id: string) => {
    if (pending !== null || id === activeEnvironmentId) return;
    setPending(id);
    try {
      if (await selectSharedEnvironment(id)) {
        window.location.replace("/");
        return;
      }
    } catch {
      // The browser may have lost its connection while the environment was starting.
    }
    setPending(null);
    toastManager.add({
      type: "error",
      title: gt("Switch environment"),
      description: gt("Environment is not connected."),
    });
  };
  const singleWsl = environments.filter((entry) => entry.label.startsWith("WSL · ")).length === 1;
  const content = (entry: typeof current, compact = false) => (
    <>
      <EnvironmentMachineIcon
        kind={entry.label.startsWith("WSL") ? "linux" : "server"}
        className="size-3.5 shrink-0"
      />
      <span className="truncate">
        {compact && singleWsl && entry.label.startsWith("WSL · ") ? "WSL" : entry.label}
      </span>
      {pending === entry.id && <span aria-hidden>…</span>}
      {!entry.online && (
        <WifiOffIcon
          className="size-3.5 shrink-0"
          aria-label={gt("Offline", { $context: "connection status" })}
        />
      )}
    </>
  );
  return (
    <div
      role="group"
      aria-label={gt("Environments")}
      className="mx-2 flex shrink-0 items-center gap-0.5 rounded-lg bg-sidebar-foreground/6 p-1 text-xs text-sidebar-muted-foreground"
    >
      {environments.length <= 3 ? (
        environments.map((entry) => (
          <Tooltip key={entry.id}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className={cn(
                    segmentClass,
                    "flex-1 aria-disabled:cursor-default",
                    !entry.online && "opacity-60",
                  )}
                />
              }
              aria-label={entry.label}
              aria-pressed={entry.id === activeEnvironmentId}
              aria-disabled={pending !== null || !entry.online || entry.id === activeEnvironmentId}
              onClick={() => {
                if (entry.online) void select(entry.id);
              }}
            >
              {content(entry, environments.length > 1)}
            </TooltipTrigger>
            <TooltipPopup side="bottom">{entry.label}</TooltipPopup>
          </Tooltip>
        ))
      ) : (
        <Menu>
          <MenuTrigger
            aria-label={gt("Switch environment")}
            render={<button type="button" className={cn(segmentClass, "flex-1")} />}
          >
            {content(current)}
            <ChevronsUpDownIcon className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="start">
            {environments.map((entry) => (
              <MenuItem
                key={entry.id}
                disabled={pending !== null || !entry.online || entry.id === activeEnvironmentId}
                onClick={() => void select(entry.id)}
              >
                {content(entry)}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      )}
    </div>
  );
}

export function EnvironmentSegments() {
  const gt = useGT();
  const navigation = useEnvironmentSwitcher();
  const [width, setWidth] = useState(256);
  const [measure] = useState(
    () => (element: HTMLDivElement) =>
      observeResize(element, ([entry]) => {
        if (entry) setWidth(Math.round(entry.contentRect.width));
      }),
  );
  if (!navigation) return <SharedEnvironmentSegments />;
  const { entries, current, scope, pins, machines, jump, showAll, menu, setMenu } = navigation;
  const ids = entries.map((entry) => entry.environmentId);
  const { shown, hidden } = environmentSegments(ids, pins, current.environmentId, width);
  const waiting = entries.filter(
    (entry) => hidden.includes(entry.environmentId) && entry.online && entry.approvals,
  );
  const more = [
    gt("More environments"),
    "+" + hidden.length,
    waiting.length
      ? gt("Pending Approval") + " · " + waiting.map((entry) => entry.label).join(", ")
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const tight = width < 285;
  const slots = (width - (tight ? 68 : 83) - (hidden.length ? 47 : 0)) / shown.length;
  return (
    <div ref={measure} className="shrink-0">
      <SharedEnvironmentSegments hideSingle />
      <div
        role="group"
        aria-label={gt("Environments")}
        className="mx-2 flex items-center gap-0.5 rounded-lg bg-sidebar-foreground/6 p-1 text-xs text-sidebar-muted-foreground"
      >
        <button
          type="button"
          className={cn(segmentClass, "shrink-0")}
          aria-pressed={scope === null}
          onClick={showAll}
        >
          {!tight && <LayersIcon className="size-3.5" />}
          {gt("All")}
        </button>
        {shown.map((id) => {
          const entry = entries.find((item) => item.environmentId === id)!;
          const state = !entry.online
            ? gt("Offline", { $context: "connection status" })
            : entry.approvals
              ? gt("Pending Approval")
              : entry.running
                ? gt("Working")
                : null;
          const title = [entry.label, entry.host, pins.includes(id) && gt("Pinned"), state]
            .filter(Boolean)
            .join(" · ");
          return (
            <Tooltip key={id}>
              <TooltipTrigger
                render={<button type="button" className={cn(segmentClass, "flex-1")} />}
                aria-label={title}
                aria-pressed={scope === id}
                onClick={() => jump(entry)}
              >
                {slots >= 86 && entry.label.length < 10 && (
                  <EnvironmentMachineIcon
                    kind={machines.get(id) ?? "server"}
                    className="size-3.5 shrink-0"
                  />
                )}
                <span className="truncate">
                  {slots < 72 && entry.label === "Windows" ? entry.label.slice(0, 3) : entry.label}
                </span>
                {!entry.online ? (
                  <WifiOffIcon className="size-3 shrink-0" />
                ) : state ? (
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      entry.approvals ? "bg-warning" : "bg-info",
                    )}
                  />
                ) : null}
              </TooltipTrigger>
              <TooltipPopup side="bottom">{title}</TooltipPopup>
            </Tooltip>
          );
        })}
        {hidden.length > 0 && (
          <Tooltip>
            <TooltipTrigger
              aria-haspopup="dialog"
              aria-expanded={menu?.kind === "overflow"}
              render={
                <button
                  type="button"
                  className={cn(
                    segmentClass,
                    "relative shrink-0 gap-0.5 border-l border-sidebar-border tabular-nums",
                  )}
                />
              }
              aria-label={more}
              onClick={(event) =>
                setMenu({ kind: "overflow", anchor: event.currentTarget.parentElement! })
              }
            >
              {waiting.length > 0 && (
                <span className="absolute end-0.5 top-0.5 size-1.5 rounded-full bg-warning" />
              )}
              +{hidden.length}
              <ChevronDownIcon className="size-3" />
            </TooltipTrigger>
            <TooltipPopup side="bottom">{more}</TooltipPopup>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
