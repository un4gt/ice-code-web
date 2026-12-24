import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PinIcon, SearchIcon, SquarePenIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { readEnvironmentScope } from "../../state/session";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Popover, PopoverPopup } from "../ui/popover";
import type { useEnvironmentSwitcher } from "./EnvironmentSwitcher";
import type { EnvironmentSummary } from "./environmentSwitcher.logic";

export type EnvironmentMenu =
  | { kind: "switch" }
  | { kind: "overflow"; anchor: HTMLElement }
  | { kind: "new"; environmentId?: EnvironmentId };

type Navigation = NonNullable<ReturnType<typeof useEnvironmentSwitcher>>;

function RecentThread({ entry }: { entry: EnvironmentSummary }) {
  const gt = useGT();
  const target = entry.recent?.target;
  const hasDraft = useComposerDraftStore((store) => {
    if (!target) return false;
    return composerDraftHasUserContent(
      store.getComposerDraft(target.kind === "draft" ? target.draftId : target.threadRef),
    );
  });
  return (
    <>
      {entry.recent?.title || entry.recent?.project?.title || gt("No threads")}
      {hasDraft && " · " + gt("Unsent draft")}
    </>
  );
}

interface Choice {
  entry: EnvironmentSummary;
  project: EnvironmentProject | null;
  disabled: boolean;
}

export function EnvironmentPicker({
  navigation,
  menu,
}: {
  navigation: Navigation;
  menu: EnvironmentMenu;
}) {
  const gt = useGT();
  const { current, previous, entries, machines, pins, togglePin, jump, create, setMenu } =
    navigation;
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const creating = menu.kind === "new";
  const title = creating ? gt("New thread") : gt("Switch environment");
  const placeholder = creating
    ? gt("Choose an environment and project")
    : gt("Search environments, hosts or recent threads");
  const preferred = creating ? current.environmentId : previous.environmentId;
  const ordered =
    menu.kind === "overflow"
      ? entries
      : entries.toSorted(
          (a, b) => Number(b.environmentId === preferred) - Number(a.environmentId === preferred),
        );
  const choices: Choice[] = [];
  const search = query.trim().toLowerCase();
  for (const entry of ordered) {
    if (creating && menu.environmentId && entry.environmentId !== menu.environmentId) continue;
    const activeProject = current.recent?.project;
    const canCreate =
      creating &&
      entry.online &&
      readEnvironmentScope(entry.environmentId, AuthOrchestrationOperateScope);
    const projects =
      creating && entry.projects.length
        ? entry.projects.toSorted(
            (a, b) =>
              Number(b === activeProject) - Number(a === activeProject) ||
              Number(b === entry.recent?.project) - Number(a === entry.recent?.project),
          )
        : [null];
    for (const project of projects) {
      const fields = [
        entry.label,
        entry.host,
        entry.environmentId,
        creating ? null : entry.recent?.title,
        creating ? null : entry.recent?.project?.title,
        project?.title,
        project?.workspaceRoot,
      ];
      if (!fields.join(" ").toLowerCase().includes(search)) continue;
      choices.push({
        entry,
        project,
        disabled: creating && (!canCreate || !project),
      });
    }
  }
  const enabled = choices.filter((choice) => !choice.disabled);
  const selected = enabled[index] ?? enabled[0];
  const close = () => setMenu(null);
  const choose = (choice: Choice) => {
    if (choice.disabled) return;
    if (choice.project) create(choice.entry, choice.project);
    else jump(choice.entry);
  };
  const content = (
    <div className="flex min-h-0 flex-col text-sm">
      <div className="flex shrink-0 items-center gap-3 border-b px-4 py-3">
        {creating ? <SquarePenIcon className="size-4" /> : <SearchIcon className="size-4" />}
        <input
          ref={input}
          value={query}
          autoComplete="off"
          aria-label={placeholder}
          placeholder={placeholder}
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={selected ? listId + "-" + choices.indexOf(selected) : undefined}
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              if (selected && !event.repeat) choose(selected);
            } else if (selected && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              event.stopPropagation();
              const next =
                (enabled.indexOf(selected) +
                  (event.key === "ArrowDown" ? 1 : -1) +
                  enabled.length) %
                enabled.length;
              setIndex(next);
              document
                .getElementById(listId + "-" + choices.indexOf(enabled[next]!))
                ?.scrollIntoView({ block: "nearest" });
            }
          }}
        />
        <button
          type="button"
          className="cursor-pointer rounded border bg-muted px-1.5 text-xs text-muted-foreground"
          onClick={close}
          aria-label={gt("Close", { $context: "button, closes the dialog" })}
        >
          {"Esc"}
        </button>
      </div>
      <div className="flex items-center justify-between px-4 pt-3 pb-1 text-xs text-muted-foreground">
        <span>
          {title} ({choices.length})
        </span>
        {!creating && (
          <span className="flex items-center gap-1">
            <PinIcon className="size-3" />
            {gt("Pin to top")}
          </span>
        )}
      </div>
      <div
        role="listbox"
        id={listId}
        aria-label={title}
        className="min-h-0 max-h-[min(55dvh,26rem)] overflow-y-auto p-2"
      >
        {!choices.length && (
          <div className="p-5 text-center text-muted-foreground">
            {gt("No matching environments")}
          </div>
        )}
        {choices.map((choice, position) => {
          const { entry, project, disabled } = choice;
          const id = entry.environmentId;
          const pinned = pins.includes(id);
          const warning = !entry.online || entry.approvals > 0;
          const state = !entry.online
            ? gt("Offline", { $context: "connection status" })
            : entry.approvals
              ? entry.approvals + " " + gt("Pending Approval")
              : entry.running
                ? entry.running + " " + gt("Working")
                : gt("Online");
          const pinLabel = (pinned ? gt("Unpin") : gt("Pin to top")) + " · " + entry.label;
          return (
            <div
              key={JSON.stringify([id, project?.id])}
              className={cn(
                "flex items-center rounded-lg pe-1",
                choice === selected && "bg-accent text-accent-foreground",
              )}
              onPointerMove={() => {
                if (!disabled) setIndex(enabled.indexOf(choice));
              }}
            >
              <button
                type="button"
                disabled={disabled}
                onClick={() => choose(choice)}
                role="option"
                aria-selected={choice === selected}
                id={listId + "-" + position}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg p-2 text-start -outline-offset-2 disabled:cursor-not-allowed disabled:opacity-55"
              >
                <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-background/75">
                  <EnvironmentMachineIcon
                    kind={machines.get(id) ?? "server"}
                    className={cn("size-4", entry === current && "text-primary")}
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <strong className="truncate font-semibold">{entry.label}</strong>
                    <span className="truncate text-xs text-muted-foreground">{entry.host}</span>
                    {entry === current && (
                      <span className="shrink-0 text-xs text-primary">{gt("Current")}</span>
                    )}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {creating ? (
                      project ? (
                        project.title + " · " + project.workspaceRoot
                      ) : (
                        gt("No projects")
                      )
                    ) : (
                      <RecentThread entry={entry} />
                    )}
                  </span>
                </span>
                <span
                  className={cn(
                    "max-w-[43%] shrink-0 text-end text-xs leading-snug text-balance",
                    warning ? "text-warning" : entry.running ? "text-info" : "text-success",
                  )}
                >
                  {state}
                </span>
              </button>
              {!creating && (
                <button
                  type="button"
                  aria-pressed={pinned}
                  aria-label={pinLabel}
                  className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-foreground/10 aria-pressed:text-primary"
                  onClick={() => {
                    togglePin(id);
                    input.current?.focus();
                  }}
                >
                  <PinIcon className={cn("size-3.5", pinned && "fill-current")} />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <div className="hidden items-center gap-2 border-t px-4 py-2.5 text-xs text-muted-foreground sm:flex">
        <kbd>{"↑ ↓"}</kbd>
        {gt("Select")}
        <kbd>{"Enter"}</kbd>
        {creating ? gt("New thread") : gt("Open")}
        <kbd className="ms-auto">{"Ctrl + `"}</kbd>
        {gt("Switch back")}
      </div>
    </div>
  );
  const onOpenChange = (open: boolean) => {
    if (!open) close();
  };
  if (menu.kind === "overflow") {
    return (
      <Popover open modal onOpenChange={onOpenChange}>
        <PopoverPopup
          aria-label={title}
          initialFocus={input}
          padding="none"
          width="lg"
          align="start"
          anchor={menu.anchor}
        >
          {content}
        </PopoverPopup>
      </Popover>
    );
  }
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup
        aria-label={title}
        initialFocus={input}
        showCloseButton={false}
        bottomStickOnMobile={false}
      >
        {content}
      </DialogPopup>
    </Dialog>
  );
}
