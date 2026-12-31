import { describe, expect, it } from "vite-plus/test";

import {
  formatAppDisplayName,
  resolveServerBackedAppDisplayName,
  resolveWebAppStageLabel,
  WEB_APP_NAME,
} from "./branding.logic";

describe("web release channel", () => {
  it("titles a self-hosted Nightly build before the server connects", () => {
    const stageLabel = resolveWebAppStageLabel({
      hostedAppChannel: undefined,
      releaseChannel: "nightly",
      development: false,
    });
    expect(formatAppDisplayName({ baseName: WEB_APP_NAME, stageLabel })).toBe(
      "ICE Code Web (Nightly)",
    );
  });

  it.each(["0.8.5-nightly.20261231.27", "0.8.5-nightly.20261231.27.1"])(
    "recognizes server %s after connecting and preserves the Nightly title",
    (primaryServerVersion) => {
      for (const fallbackStageLabel of ["Beta", "Nightly"]) {
        expect(
          resolveServerBackedAppDisplayName({
            baseName: WEB_APP_NAME,
            fallbackStageLabel,
            fallbackDisplayName: formatAppDisplayName({
              baseName: WEB_APP_NAME,
              stageLabel: fallbackStageLabel,
            }),
            primaryServerVersion,
          }),
        ).toBe("ICE Code Web (Nightly)");
      }
    },
  );
});
