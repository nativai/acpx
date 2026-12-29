import fs from "node:fs/promises";
import path from "node:path";

/**
 * Makes this machine ask the file server again what is in `dir`. Call it before a question whose answer
 * "not there" would matter, when another pod may just have created the file (brick 234fb6c8).
 *
 * WHY. The state folder is NFS. A machine that was told "no such file" remembers it for up to a second
 * (`acdirmax=1`), for every process on it, and answers `stat` AND `open` of that name from memory. A packed
 * conversation then had neither form for a start that came right after the packing: "missing transcript".
 *
 * ⚠️ `stat` OR `open` OF THE FILE, OR `stat` OF THE FOLDER, IS NOT ENOUGH, AND WAITING IS NOT NEEDED.
 * Measured between two machines, seen of 10 files created 0.2 s before: `stat` 0, `open` 0, `stat` of the
 * folder 0; OPENING the folder 10 (NFS checks a folder whenever it is opened). Two pods on ONE machine share
 * the memory and show nothing: test it on two machines.
 */
export async function askServerAgain(dir: string): Promise<void> {
  const parent = path.dirname(dir);
  if (!(await openFolder(dir)) && parent !== dir) {
    await askServerAgain(parent); // the folder itself may be a remembered absence
    await openFolder(dir);
  }
}

async function openFolder(dir: string): Promise<boolean> {
  try {
    await (await fs.opendir(dir)).close();
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}
