import type { WorkspaceFilePreview } from "@t3tools/contracts";

const MAX_FILE_BYTES = 1024 * 1024;

export function validFileText(text: string): boolean {
  return (
    text.length <= MAX_FILE_BYTES &&
    !/[\0\uD800-\uDFFF]/u.test(text) &&
    new TextEncoder().encode(text).byteLength <= MAX_FILE_BYTES
  );
}

export function isWritablePreview(
  file: WorkspaceFilePreview | null,
): file is WorkspaceFilePreview & {
  revision: string;
  text: string;
} {
  return Boolean(
    file?.revision &&
    file.text !== null &&
    !file.truncated &&
    file.byteLen <= MAX_FILE_BYTES &&
    !file.text.includes("\0"),
  );
}

export function editableText(text: string) {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

export function fileTextForSave(original: string, edited: string): string {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = edited.replace(/\r\n?/g, "\n");
  if (!original.includes("\r")) return bom + text;
  const ending = original.match(/\r\n?|\n/)![0];
  if (!original.replaceAll(ending, "").match(/[\r\n]/)) {
    return bom + text.replaceAll("\n", ending);
  }

  // Preserve the separators of unchanged trailing lines even after an insertion or deletion.
  const endings = original.match(/\r\n?|\n/g)!;
  const before = editableText(original).split("\n");
  const after = text.split("\n");
  let tail = 0;
  while (
    tail < Math.min(before.length, after.length) &&
    before.at(-1 - tail) === after.at(-1 - tail)
  ) {
    tail++;
  }
  const delta = after.length - before.length;
  let line = 0;
  return (
    bom +
    text.replaceAll("\n", () => {
      const index = line++;
      if (index >= after.length - tail) return endings[index - delta] ?? ending;
      return endings[index] ?? ending;
    })
  );
}
