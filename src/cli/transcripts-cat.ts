import path from "node:path";
import { ZST_SUFFIX } from "../session/archive/compressed.js";
import { readConversationFile } from "../session/packed/packed-file.js";
import { EXIT_CODES } from "../types.js";

/**
 * `acpx transcripts cat <absolute path>` (brick 234fb6c8, CONTRACT.md 3): the one way for atrium and the
 * scripts to read a packed conversation. Started straight from `src/cli.ts`, so keep its imports light:
 * `test/packed-conversations.test.ts` "cat loads".
 */
const PLAIN_SUFFIX = ".jsonl";

export async function catConversation(files: string[]): Promise<number> {
  const file = files.length === 1 ? files[0] : "";
  const plainPath = file.endsWith(`${PLAIN_SUFFIX}${ZST_SUFFIX}`)
    ? file.slice(0, -ZST_SUFFIX.length)
    : file;
  if (!path.isAbsolute(file) || !plainPath.endsWith(PLAIN_SUFFIX)) {
    return fail(EXIT_CODES.USAGE, `expected one absolute path to a .jsonl or .jsonl.zst file`);
  }
  try {
    const found = await readConversationFile(plainPath);
    if (!found) {
      return fail(EXIT_CODES.NO_SESSION, `neither ${plainPath} nor its .zst is there`);
    }
    await writeAll(found.bytes);
    return EXIT_CODES.SUCCESS;
  } catch (error) {
    return fail(EXIT_CODES.ERROR, (error as Error).message);
  }
}

async function writeAll(bytes: Buffer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.once("error", reject);
    process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()));
  });
}

function fail(code: number, message: string): number {
  process.stderr.write(`acpx transcripts cat: ${message}\n`);
  return code;
}
