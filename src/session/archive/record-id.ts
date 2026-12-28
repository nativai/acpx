import { sessionRecordFileName } from "../persistence/repository.js";
import { sessionBaseDir } from "../persistence/session-base-dir.js";
import { archivedFileExists } from "./compressed.js";
import { sessionArchiveDirFor } from "./paths.js";

/**
 * Brick 7ea04d87 — an id that stands in the archive is taken: atrium records a session's owner once,
 * under its id, so a new session under an archived one's id would be given that owner. Call it after
 * the check of the active record. No lock and no spawn ledger here (brick 750d674d).
 */
export async function archivedRecordIdRefusal(recordId: string): Promise<string | undefined> {
  const archiveDir = sessionArchiveDirFor(sessionBaseDir());
  if (!(await archivedFileExists(archiveDir, sessionRecordFileName(recordId)))) {
    return undefined;
  }
  return (
    `record-id ${recordId} belongs to an archived session; refusing to create another session under it. ` +
    `To continue that session, restore it: acpx sessions restore ${recordId}`
  );
}
