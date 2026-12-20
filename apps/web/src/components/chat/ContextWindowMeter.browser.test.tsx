import "~/index.css";

import { ProviderThreadId } from "@t3tools/contracts";
import { deriveLatestContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ContextWindowMeter } from "./ContextWindowMeter";

it("keeps the context popover pinned and protects the draft when the queue changes", async () => {
  const usage = deriveLatestContextWindowSnapshot([], null, {
    id: ProviderThreadId.make("native"),
    updatedAt: DateTime.makeUnsafe("2026-12-20T00:00:00Z"),
    contextUsage: {
      usedTokens: 173508,
      maxTokens: 258400,
      totalProcessedTokens: 1245860,
      autoCompactThreshold: 230000,
    },
  });
  const compact = vi.fn();
  const submit = vi.fn();
  const view = (queued: boolean) => (
    <form
      style={{ paddingTop: 190 }}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <textarea aria-label="Draft" defaultValue="Keep my draft" />
      <ContextWindowMeter
        state={{
          threadKey: "t",
          usage,
          compacting: false,
          supportsCompaction: true,
          queued,
          automatic: true,
        }}
        disabled={false}
        hidden={false}
        onCompact={compact}
      />
    </form>
  );
  await using screen = await render(view(false));
  const trigger = screen.getByRole("button", { name: /Context window.*67%/ });
  const draft = screen.getByRole("textbox");
  const button = page.getByRole("button", { name: "Compact context" });
  await draft.click();
  await trigger.hover();
  await expect.element(button).toBeVisible();
  await expect.element(draft).toHaveFocus();
  await trigger.click();
  await draft.hover();
  await expect.element(button).toBeVisible();
  await screen.rerender(view(true));
  await expect.element(button).toBeDisabled();
  await screen.rerender(view(false));
  await button.click();
  expect(compact).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  await expect.element(draft).toHaveValue("Keep my draft");
  await userEvent.keyboard("{Escape}");
  await expect.element(button).not.toBeInTheDocument();
});
