/**
 * @file Unified diff text for file changes, so `FileChange.diff` has one shape
 * whichever runtime made the change.
 */

/** A whole file as one hunk: every line added (a new file) or removed (a deleted one). Empty for an empty file. */
export function wholeFileDiff(sign: "+" | "-", text: string): string {
  if (!text) return "";
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  const range = `0,0`;
  const span = `1,${lines.length}`;
  return [sign === "+" ? `@@ -${range} +${span} @@` : `@@ -${span} +${range} @@`, ...lines.map((line) => sign + line)].join("\n");
}

/** Hunks as `{ oldStart, oldLines, newStart, newLines, lines }` (the `diff` package's shape) as unified diff text. */
export function hunksDiff(hunks: ReadonlyArray<Record<string, any>>): string {
  return hunks
    .map((hunk) => [`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...(Array.isArray(hunk.lines) ? hunk.lines : [])].join("\n"))
    .join("\n");
}

/** Marks, while diffing, a last line that has no newline after it. */
const NO_NEWLINE = "\u0000";

/** Largest table kept while diffing, in cells. */
const MAX_DIFF_CELLS = 4_000_000;

/** One line of an edit script: " " kept, "-" removed, "+" added. */
type DiffOp = [" " | "-" | "+", string];

/** Every old line removed, then every new one added. */
function replaceOps(a: readonly string[], b: readonly string[]): DiffOp[] {
  return [...a.map((line): DiffOp => ["-", line]), ...b.map((line): DiffOp => ["+", line])];
}

/** The edit script from a longest-common-subsequence table, which takes a cell for each pair of lines. */
function tableOps(a: readonly string[], b: readonly string[]): DiffOp[] {
  const lcs: Uint32Array[] = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) ops.push([" ", a[i++]!]), j++;
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) ops.push(["-", a[i++]!]);
    else ops.push(["+", b[j++]!]);
  }
  while (i < a.length) ops.push(["-", a[i++]!]);
  while (j < b.length) ops.push(["+", b[j++]!]);
  return ops;
}

/**
 * The edit script by Myers' algorithm, whose table grows with the number of changed lines and not
 * the length of the texts: for long texts with few changes. Undefined when they differ by too much
 * for a table of `MAX_DIFF_CELLS`.
 */
function sparseOps(a: readonly string[], b: readonly string[]): DiffOp[] | undefined {
  const maxEdits = Math.min(a.length + b.length, Math.floor(Math.sqrt(MAX_DIFF_CELLS)) - 1);
  // Lines compare as numbers, since long texts are walked many times.
  const ids = new Map<string, number>();
  const numbered = (lines: readonly string[]) => Int32Array.from(lines, (line) => {
    let id = ids.get(line);
    if (id === undefined) ids.set(line, (id = ids.size));
    return id;
  });
  const x = numbered(a);
  const y = numbered(b);
  // rows[d][k + d]: how far into `a` the furthest path with d edits gets on diagonal k (old minus new position).
  const rows: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= maxEdits && found < 0; d += 1) {
    const previous = rows[d - 1];
    const row = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      let i = previous ? stepInto(previous, d, k).i : 0;
      while (i < x.length && i - k < y.length && x[i] === y[i - k]) i += 1;
      row[k + d] = i;
      if (i >= x.length && i - k >= y.length) {
        found = d;
        break;
      }
    }
    rows.push(row);
  }
  if (found < 0) return undefined;
  // Walked back from the end, so the script is built in reverse.
  const ops: DiffOp[] = [];
  let i = a.length;
  let j = b.length;
  for (let d = found; d > 0; d -= 1) {
    const step = stepInto(rows[d - 1]!, d, i - j);
    while (i > step.i) ops.push([" ", a[--i]!]), j--;
    if (step.added) ops.push(["+", b[--j]!]);
    else ops.push(["-", a[--i]!]);
  }
  while (i > 0) ops.push([" ", a[--i]!]);
  return ops.reverse();
}

/** How the furthest path with `d` edits arrives on diagonal `k` from the row before: by adding a line, or removing one. */
function stepInto(previous: Int32Array, d: number, k: number): { i: number; added: boolean } {
  const added = k === -d || (k !== d && previous[k + d - 2]! < previous[k + d]!);
  return { i: added ? previous[k + d]! : previous[k + d - 2]! + 1, added };
}

/** The edit script between two lists of lines. Lines shared at the start and end are matched first, so only the middle is searched. */
function editScript(a: readonly string[], b: readonly string[]): DiffOp[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const before = a.slice(start, a.length - end);
  const after = b.slice(start, b.length - end);
  const middle = !before.length || !after.length ? replaceOps(before, after)
    : before.length * after.length <= MAX_DIFF_CELLS ? tableOps(before, after)
    : (sparseOps(before, after) ?? replaceOps(before, after));
  const kept = (lines: readonly string[]) => lines.map((line): DiffOp => [" ", line]);
  return [...kept(a.slice(0, start)), ...middle, ...kept(a.slice(a.length - end))];
}

/**
 * Unified diff hunks between two texts, with three lines of context, in the same
 * shape as `wholeFileDiff`. For runtimes that report an edit as before-and-after
 * text (ACP agents).
 */
export function unifiedDiff(before: string, after: string, context = 3): string {
  if (before === after) return "";
  // A last line without a newline differs from the same line with one; a marker keeps them apart until output.
  const split = (text: string) => {
    if (!text) return [];
    const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
    if (!text.endsWith("\n")) lines[lines.length - 1] += NO_NEWLINE;
    return lines;
  };
  const a = split(before);
  const b = split(after);
  if (!a.length) return wholeFileDiff("+", after);
  if (!b.length) return wholeFileDiff("-", before);
  const ops = editScript(a, b);
  // Changes closer than twice the context share a hunk; each hunk keeps `context` unchanged lines either side.
  const changes = ops.flatMap(([op], index) => (op === " " ? [] : [index]));
  const hunks: string[] = [];
  let next = 0;
  // Lines of each text before `counted`, carried from hunk to hunk.
  let counted = 0;
  let oldLines = 0;
  let newLines = 0;
  while (next < changes.length) {
    let last = changes[next]!;
    let following = next + 1;
    while (following < changes.length && changes[following]! - last - 1 <= context * 2) last = changes[following++]!;
    const from = Math.max(0, changes[next]! - context);
    const to = Math.min(ops.length, last + 1 + context);
    for (; counted < from; counted += 1) {
      if (ops[counted]![0] !== "+") oldLines += 1;
      if (ops[counted]![0] !== "-") newLines += 1;
    }
    const oldStart = oldLines + 1;
    const newStart = newLines + 1;
    const lines = ops.slice(from, to);
    const oldCount = lines.filter(([op]) => op !== "+").length;
    const newCount = lines.filter(([op]) => op !== "-").length;
    const body = lines.flatMap(([op, line]) => (line.endsWith(NO_NEWLINE) ? [op + line.slice(0, -NO_NEWLINE.length), "\\ No newline at end of file"] : [op + line]));
    hunks.push([`@@ -${oldCount ? oldStart : oldStart - 1},${oldCount} +${newCount ? newStart : newStart - 1},${newCount} @@`, ...body].join("\n"));
    next = following;
  }
  return hunks.join("\n");
}

