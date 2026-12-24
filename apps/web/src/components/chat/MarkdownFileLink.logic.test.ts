import { expect, it } from "vite-plus/test";

import {
  sandboxProjectPath,
  shouldUseMarkdownFileBrowserPrimaryAction,
} from "./MarkdownFileLink.logic";

it("resolves sandbox artifacts only as project copies", () => {
  expect(sandboxProjectPath("sandbox:/mnt/data/img/%E9%B8%9F%201.png")).toBe("img/鸟 1.png");
  for (const href of [
    "sandbox:/mnt/data/",
    "sandbox:/mnt/data/%2e%2e/secret",
    "sandbox:/mnt/data/img%5c..%5csecret",
    "sandbox:/mnt/data//etc/passwd",
    "sandbox:/mnt/data/C:/Windows/file",
    "sandbox:/etc/passwd",
    "sandbox:/mnt/data/%zz",
  ])
    expect(sandboxProjectPath(href)).toBeNull();
});

it("opens PDFs in the file panel and uses the browser only when no other destination exists", () => {
  expect(
    shouldUseMarkdownFileBrowserPrimaryAction({
      canOpenInEditor: true,
      canOpenInBrowser: true,
      canOpenInPanel: true,
    }),
  ).toBe(false);
  expect(
    shouldUseMarkdownFileBrowserPrimaryAction({
      canOpenInEditor: false,
      canOpenInBrowser: true,
      canOpenInPanel: true,
    }),
  ).toBe(false);
  expect(
    shouldUseMarkdownFileBrowserPrimaryAction({
      canOpenInEditor: false,
      canOpenInBrowser: true,
      canOpenInPanel: false,
    }),
  ).toBe(true);
});
