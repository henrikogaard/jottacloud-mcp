export type TextEdit = {
  old_text: string;
  new_text: string;
  replace_all?: boolean;
};

export type EditApplyResult = {
  updated: string;
  replacements: number;
};

export function applyTextEdits(original: string, edits: TextEdit[]): EditApplyResult {
  if (edits.length === 0) {
    throw new Error("At least one edit is required");
  }
  let current = original;
  let totalReplacements = 0;

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;
    if (!edit.old_text) {
      throw new Error(`Edit #${i + 1} has empty old_text`);
    }
    const occurrences = countOccurrences(current, edit.old_text);
    if (occurrences === 0) {
      throw new Error(`Edit #${i + 1} target not found in file`);
    }
    if (occurrences > 1 && !edit.replace_all) {
      throw new Error(
        `Edit #${i + 1} matched ${occurrences} occurrences. Provide more surrounding context or pass replace_all=true.`,
      );
    }
    if (edit.replace_all) {
      current = current.split(edit.old_text).join(edit.new_text);
      totalReplacements += occurrences;
    } else {
      const idx = current.indexOf(edit.old_text);
      current = current.slice(0, idx) + edit.new_text + current.slice(idx + edit.old_text.length);
      totalReplacements += 1;
    }
  }

  return { updated: current, replacements: totalReplacements };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const found = haystack.indexOf(needle, pos);
    if (found < 0) return count;
    count += 1;
    pos = found + needle.length;
  }
}

export function formatLineDiff(path: string, before: string, after: string, maxLines = 120): string {
  if (before === after) {
    return "(no changes)";
  }
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const out: string[] = [`--- ${path} (before)`, `+++ ${path} (after)`];
  const ctxStart = Math.max(0, prefix - 2);
  const aEnd = a.length - suffix;
  const bEnd = b.length - suffix;
  const ctxEndA = Math.min(a.length, aEnd + 2);

  out.push(`@@ -${ctxStart + 1},${Math.max(0, ctxEndA - ctxStart)} +${ctxStart + 1},${Math.max(0, bEnd - ctxStart + Math.min(2, suffix))} @@`);
  for (let i = ctxStart; i < prefix; i++) out.push(` ${a[i]}`);
  for (let i = prefix; i < aEnd; i++) out.push(`-${a[i]}`);
  for (let i = prefix; i < bEnd; i++) out.push(`+${b[i]}`);
  for (let i = aEnd; i < ctxEndA; i++) out.push(` ${a[i]}`);

  if (out.length > maxLines) {
    return `${out.slice(0, maxLines).join("\n")}\n... (${out.length - maxLines} more diff lines truncated)`;
  }
  return out.join("\n");
}
