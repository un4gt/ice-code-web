import {
  AuthFilesystemReadScope,
  type AssetResource,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { resolveAssetUrl } from "../assets/assetUrls";
import { toastManager } from "../components/ui/toast";
import { isElectron } from "../env";
import { assetEnvironment } from "../state/assets";
import {
  readEnvironmentScope,
  readPreparedConnection,
  useEnvironmentScope,
} from "../state/session";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

export const isHtmlFile = (path: string) => /\.html?$/i.test(path);

type HtmlFile = Extract<AssetResource, { _tag: "workspace-file" | "draft-workspace-file" }>;

// The server serves HTML as an attachment. Only the sandboxed frame sees its markup.
const previewPolicy =
  "default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:";

export function useOpenHtmlFile(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  if (!environmentId || !canRead || isElectron) return null;

  return async (resource: HtmlFile) => {
    if (!isHtmlFile(resource.path) || !readEnvironmentScope(environmentId, AuthFilesystemReadScope))
      return;
    const connection = readPreparedConnection(environmentId);
    const fail = () =>
      toastManager.add({ type: "error", title: gt("Unable to open file in browser") });
    if (!connection) {
      fail();
      return;
    }
    // Reserve the tab while the browser still recognizes the menu click.
    const tab = window.open("about:blank", "_blank");
    if (!tab) {
      fail();
      return;
    }
    tab.opener = null;
    const page = tab.document;
    page.title = resource.path.split(/[\\/]/).at(-1) ?? resource.path;
    page.body.textContent = gt("Loading…");
    try {
      const result = await createUrl({ environmentId, input: { resource } });
      if (result._tag === "Failure") throw new Error();
      const url = resolveAssetUrl(connection.httpBaseUrl, result.value.relativeUrl);
      if (!url || new URL(url).origin !== new URL(connection.httpBaseUrl).origin) throw new Error();
      const response = await fetch(url, {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
      });
      if (!response.ok || !/^text\/html(?:;|$)/i.test(response.headers.get("content-type") ?? ""))
        throw new Error();
      const html = await response.text();
      if (tab.closed) return;
      if (!readEnvironmentScope(environmentId, AuthFilesystemReadScope)) throw new Error();
      // oxlint-disable-next-line react/iframe-missing-sandbox -- Set sandbox before assigning srcdoc on this detached DOM element.
      const frame = page.createElement("iframe");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.title = page.title;
      frame.referrerPolicy = "no-referrer";
      frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0";
      frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${previewPolicy}">${html}`;
      page.body.replaceChildren(frame);
    } catch {
      page.body.textContent = gt("Unable to open file in browser");
      fail();
    }
  };
}
