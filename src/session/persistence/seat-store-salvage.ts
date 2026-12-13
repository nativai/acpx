import fs from "node:fs/promises";
import path from "node:path";

/**
 * Brick e938ca7a — SEAT NAMES SALVAGED FROM A QUARANTINED STORE COPY.
 *
 * Since D-NAME-HARD-MIGRATION a seat's name lives ONLY on its row in the seat store:
 * records carry none, and an index entry's `name` is a projection of the row. So when
 * an operator follows the malformed-store advice (`seatStoreUnhealthyMessage`) —
 * rename the store to `<store>.corrupt-<timestamp>`, put `{}` in its place, run
 * `acpx seats backfill --apply` — the quarantined copy is the ONLY place the names
 * still exist. The backfill reads them back from it (`readQuarantinedSeatNames`);
 * every other row field is still derived from the records.
 */

/** The prefix a quarantined copy's basename carries, beside the store. */
export function quarantinedStorePrefix(storePath: string): string {
  return `${path.basename(storePath)}.corrupt-`;
}

/** A salvaged name counts only when the row agrees with its key and names something. */
function usableName(key: string, row: unknown): string | undefined {
  if (typeof row !== "object" || row === null || Array.isArray(row)) {
    return undefined;
  }
  const fields = row as Record<string, unknown>;
  if (fields.seat_id !== key || typeof fields.name !== "string") {
    return undefined;
  }
  return fields.name.trim() || undefined;
}

type BraceScan = { depth: number; inString: boolean; escaped: boolean };

/** One character inside a JSON string: only an unescaped `"` ends it. */
function stepInString(scan: BraceScan, char: string | undefined): void {
  if (scan.escaped) {
    scan.escaped = false;
  } else if (char === "\\") {
    scan.escaped = true;
  } else if (char === '"') {
    scan.inString = false;
  }
}

/** One character outside a string; true when it closes the outermost object. */
function stepOutsideString(scan: BraceScan, char: string | undefined): boolean {
  if (char === '"') {
    scan.inString = true;
  } else if (char === "{") {
    scan.depth += 1;
  } else if (char === "}") {
    scan.depth -= 1;
    return scan.depth === 0;
  }
  return false;
}

/**
 * The index one past the `}` that closes the object opening at `start` (which must be a
 * `{`), or `-1` when the text ends first (a truncated row). String- and escape-aware: a
 * brace or quote inside a JSON string does not count.
 */
function balancedObjectEnd(text: string, start: number): number {
  const scan: BraceScan = { depth: 0, inString: false, escaped: false };
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (scan.inString) {
      stepInString(scan, char);
    } else if (stepOutsideString(scan, char)) {
      return index + 1;
    }
  }
  return -1;
}

/**
 * A key opening an object: `"<key>": {`. The key may not hold a quote, a backslash or a
 * newline (seat ids are UUIDs), and its opening quote may not be an ESCAPED one — so a
 * match can never start or end inside a JSON string such as a name holding `\": {`.
 */
const ROW_START = /(?<!\\)"([^"\\\n]+)"\s*:\s*\{/g;

/** The whole file as a top-level object, or undefined when it is not one. */
function parseWholeObject(text: string): Record<string, unknown> | undefined {
  try {
    const whole: unknown = JSON.parse(text);
    return typeof whole === "object" && whole !== null && !Array.isArray(whole)
      ? (whole as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Every `"<key>": {…}` object in a text whose top level does not parse, that parses alone. */
function scanRows(text: string): [string, unknown][] {
  const rows: [string, unknown][] = [];
  for (const match of text.matchAll(ROW_START)) {
    const open = match.index + match[0].length - 1;
    const end = balancedObjectEnd(text, open);
    if (end === -1) {
      continue;
    }
    try {
      rows.push([match[1] ?? "", JSON.parse(text.slice(open, end))]);
    } catch {
      // A fragment that does not parse is skipped.
    }
  }
  return rows;
}

/**
 * Every usable `seat id → name` in a seat-store file's TEXT, tolerant of corruption.
 *
 * A file whose top level parses is read whole. One that does not (truncated, garbage
 * between rows) is scanned for `"<key>": {`, each such object is cut out by balanced
 * brace matching and parsed on its own, and any fragment that does not parse is skipped.
 * Either way a name counts only when the row's own `seat_id` equals its key and its
 * `name` is a string that is non-empty after trim (the trimmed value is returned). A
 * duplicated key resolves as `JSON.parse` would: the last usable row wins.
 */
export function salvageSeatNames(text: string): Map<string, string> {
  const whole = parseWholeObject(text);
  const rows = whole === undefined ? scanRows(text) : Object.entries(whole);
  const names = new Map<string, string>();
  for (const [key, row] of rows) {
    const name = usableName(key, row);
    if (name !== undefined) {
      names.set(key, name);
    }
  }
  return names;
}

export type QuarantinedSeatNames = {
  /** Seat id → the salvaged name and the copy it came from (the newest copy that names it). */
  names: Map<string, { name: string; file: string }>;
  /** Every quarantined copy found beside the store, newest mtime first. */
  files: string[];
  /** Copies that could not be read — skipped, never a reason to abort. */
  unreadable: { file: string; message: string }[];
};

/**
 * The names in every quarantined copy beside `storePath` — files in its directory whose
 * basename starts with `<store basename>.corrupt-` — read newest mtime first; for each
 * seat id the first copy that yields a usable name wins. Never throws: a copy that cannot
 * be read is listed in `unreadable`, and an unreadable directory yields nothing.
 */
export async function readQuarantinedSeatNames(storePath: string): Promise<QuarantinedSeatNames> {
  const result: QuarantinedSeatNames = { names: new Map(), files: [], unreadable: [] };
  for (const file of await listQuarantinedCopies(storePath, result.unreadable)) {
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (error) {
      result.unreadable.push({ file, message: errorMessage(error) });
      continue;
    }
    result.files.push(file);
    for (const [seatId, name] of salvageSeatNames(text)) {
      if (!result.names.has(seatId)) {
        result.names.set(seatId, { name, file });
      }
    }
  }
  return result;
}

/** The quarantined copies beside `storePath`, newest mtime first; a copy whose `stat`
 * fails goes to `unreadable`. An unreadable directory lists nothing. */
async function listQuarantinedCopies(
  storePath: string,
  unreadable: QuarantinedSeatNames["unreadable"],
): Promise<string[]> {
  const dir = path.dirname(storePath);
  const prefix = quarantinedStorePrefix(storePath);
  let entries: string[];
  try {
    entries = (await fs.readdir(dir)).filter((entry) => entry.startsWith(prefix));
  } catch {
    return [];
  }
  const dated: { file: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    const file = path.join(dir, entry);
    try {
      const stat = await fs.stat(file);
      if (stat.isFile()) {
        dated.push({ file, mtimeMs: stat.mtimeMs });
      }
    } catch (error) {
      unreadable.push({ file, message: errorMessage(error) });
    }
  }
  dated.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
  return dated.map((copy) => copy.file);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
