// Test seam for brick 24023bc1 (test/set-metadata-fresh-record.test.ts) — loaded with `node --import` into the
// CLI process of an `acpx sessions set-metadata` only. It writes the file named by SETMETA_WAIT_MARKER the
// FIRST time this process's attempt to create the record's lock (`<record>.json.lock`, SETMETA_LOCK_PATH) is
// refused with EEXIST — i.e. the process is now waiting on a lock the test holds. The marker records whether
// the process had already READ the record file (SETMETA_RECORD_PATH) by then, so the test can assert, not
// assume, that its pre-lock read happened before the window it opens. Product code is untouched.
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const marker = process.env.SETMETA_WAIT_MARKER;
const lockPath = process.env.SETMETA_LOCK_PATH;
const recordPath = process.env.SETMETA_RECORD_PATH;

if (marker && lockPath && recordPath) {
  let recordReads = 0;
  let marked = false;
  const isRecord = (file: unknown): boolean => typeof file === "string" && file === recordPath;

  const originalReadFile = fsp.readFile;
  fsp.readFile = (async (...args: Parameters<typeof fsp.readFile>) => {
    if (isRecord(args[0])) {
      recordReads += 1;
    }
    return await originalReadFile(...args);
  }) as typeof fsp.readFile;

  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    if (isRecord(args[0])) {
      recordReads += 1;
    }
    return originalReadFileSync(...args);
  }) as typeof fs.readFileSync;

  const originalOpen = fsp.open;
  fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
    if (isRecord(args[0])) {
      recordReads += 1;
    }
    return await originalOpen(...args);
  }) as typeof fsp.open;

  const originalLink = fsp.link;
  fsp.link = async (existingPath, newPath) => {
    try {
      await originalLink(existingPath, newPath);
    } catch (error) {
      if (!marked && newPath === lockPath && (error as NodeJS.ErrnoException).code === "EEXIST") {
        marked = true;
        fs.writeFileSync(marker, JSON.stringify({ recordReadsBeforeWait: recordReads }));
      }
      throw error;
    }
  };
  // Named imports (`import { readFile } from "node:fs/promises"`) see the patches only after this.
  syncBuiltinESMExports();
}
