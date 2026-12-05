import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { AGENT_REGISTRY } from "../src/agent-registry.js";
import { exportSession } from "../src/session/export.js";
import { importSession } from "../src/session/import.js";
import { resolveSessionRecord } from "../src/session/persistence.js";
import { mintSeatRow, readSeatStore } from "../src/session/persistence/seat-store.js";
import { sessionBaseDir } from "../src/session/persistence/session-base-dir.js";
import {
  makeSessionRecord,
  sessionFilePath,
  writeSessionRecordFile,
} from "./runtime-test-helpers.js";
import { withTempHome } from "./temp-home.js";

// brick d1d9710c, check c7cba87f: a pod exported its own session, edited the archive's
// `session.state.seat_id` to a victim's seat (`holder_active: true`), and imported it. The import spread
// `...sourceRecord`, so the new record landed IN the victim's seat as its active holder. An import is a
// NEW session: it mints its own seat, and carries no seat, holder or lineage field from an archive.

const VICTIM_SEAT = "0d1d9710-0000-4000-8000-00000000517e";
const VICTIM_ID = "0d1d9710-0000-4000-8000-0000000000a1";
const ATTACKER_ID = "0d1d9710-0000-4000-8000-0000000000b2";

test("a crafted archive naming a foreign seat_id imports into a NEW seat; the victim seat's row and holder are unchanged", async () => {
  await withTempHome(
    "acpx-import-seat-",
    async (home) => {
      const cwd = path.join(home, "work");
      await fs.mkdir(cwd, { recursive: true });
      // The victim: an active holder of its seat, with the seat's row in the store.
      await writeSessionRecordFile(
        home,
        makeSessionRecord({
          acpxRecordId: VICTIM_ID,
          acpSessionId: "victim-acp",
          agentCommand: AGENT_REGISTRY.claude ?? "",
          cwd,
          seatId: VICTIM_SEAT,
          holderOrdinal: 1,
          holderActive: true,
        }),
      );
      await mintSeatRow(sessionBaseDir(), {
        seatId: VICTIM_SEAT,
        holderId: VICTIM_ID,
        name: "victim seat",
        createdAt: "2026-12-05T00:00:00.000Z",
        brickId: undefined,
      });
      const victimRowBefore = JSON.stringify(
        (await readSeatStore(sessionBaseDir())).seats.get(VICTIM_SEAT),
      );
      const victimRecordBefore = await fs.readFile(sessionFilePath(home, VICTIM_ID), "utf8");
      assert.ok(victimRowBefore, "the victim's seat row exists");

      // The attacker's own session, exported, then the archive edited to claim the victim's seat.
      await writeSessionRecordFile(
        home,
        makeSessionRecord({
          acpxRecordId: ATTACKER_ID,
          acpSessionId: "attacker-acp",
          agentCommand: AGENT_REGISTRY.claude ?? "",
          cwd,
        }),
      );
      const archivePath = path.join(home, "archive.json");
      await exportSession({ sessionId: ATTACKER_ID }, archivePath);
      const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
        session: { state: Record<string, unknown> };
      };
      Object.assign(archive.session.state, {
        seat_id: VICTIM_SEAT,
        holder_active: true,
        holder_ordinal: 2,
        parent_seat_id: VICTIM_SEAT,
        parent_session_id: VICTIM_ID,
        spawned_by_session_id: VICTIM_ID,
        forked_from_session_id: VICTIM_ID,
      });
      await fs.writeFile(archivePath, JSON.stringify(archive), "utf8");
      // As in the round-trip test: the exported source leaves the store, or its provider session id collides.
      await fs.rm(sessionFilePath(home, ATTACKER_ID));

      const imported = await importSession(archivePath);
      const record = await resolveSessionRecord(imported.record_id);
      assert.notEqual(record.seatId, VICTIM_SEAT, "not the victim's seat");
      assert.match(record.seatId ?? "", /^[0-9a-f-]{36}$/u, "a freshly minted seat");
      assert.equal(record.holderOrdinal, 1);
      assert.equal(record.holderActive, true);
      for (const field of [
        "parentSeatId",
        "parentSessionId",
        "spawnedBySessionId",
        "forkedFromSessionId",
      ] as const) {
        assert.equal(record[field], undefined, `${field} is not carried`);
      }

      const store = await readSeatStore(sessionBaseDir());
      assert.equal(
        JSON.stringify(store.seats.get(VICTIM_SEAT)),
        victimRowBefore,
        "the victim's seat row is unchanged",
      );
      assert.equal(
        await fs.readFile(sessionFilePath(home, VICTIM_ID), "utf8"),
        victimRecordBefore,
        "the victim's record is unchanged",
      );
      assert.ok(store.seats.get(record.seatId ?? ""), "the new seat has its own row");
    },
    { pin: ["HOME", "ACPX_STATE_HOME"] },
  );
});

test("a crafted archive carrying a victim's principal_*, started_by_* and created_by_* imports with the IMPORTER's principal and none of the victim's provenance", async () => {
  await withTempHome(
    "acpx-import-principal-",
    async (home) => {
      const cwd = path.join(home, "work");
      await fs.mkdir(cwd, { recursive: true });
      await writeSessionRecordFile(
        home,
        makeSessionRecord({
          acpxRecordId: ATTACKER_ID,
          acpSessionId: "attacker-acp-2",
          agentCommand: AGENT_REGISTRY.claude ?? "",
          cwd,
        }),
      );
      const archivePath = path.join(home, "archive.json");
      await exportSession({ sessionId: ATTACKER_ID }, archivePath);
      await fs.rm(sessionFilePath(home, ATTACKER_ID));
      const archive = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
        session: { state: Record<string, unknown> };
      };
      archive.session.state.metadata = {
        principal_via: "started",
        principal_id: "p-0000000000000000dead",
        principal_name: "Victim Person",
        started_by_kind: "person",
        started_by_name: "Victim Person",
        created_by_kind: "person",
        created_by_ref: "person:victim",
        title_hint: "kept",
      };
      await fs.writeFile(archivePath, JSON.stringify(archive), "utf8");

      const IMPORTER_ID = "0d1d9710-0000-4000-8000-0000000000c3";
      const imported = await importSession(archivePath, {
        principalCreator: {
          acpxRecordId: IMPORTER_ID,
          principal: {
            principal_via: "started",
            principal_id: "p-00000000000000000001",
            principal_name: "Importer",
          },
        },
      });
      const metadata = (await resolveSessionRecord(imported.record_id)).metadata ?? {};
      assert.equal(metadata.principal_id, "p-00000000000000000001");
      assert.equal(metadata.principal_name, "Importer");
      assert.equal(metadata.principal_via, "inherited");
      assert.equal(metadata.principal_from, IMPORTER_ID);
      assert.equal(JSON.stringify(metadata).includes("ictim"), false, JSON.stringify(metadata));
      assert.equal(
        JSON.stringify(metadata).includes("dead"),
        false,
        "the victim's person id is gone",
      );
      for (const key of Object.keys(metadata)) {
        assert.equal(/^(started_by_|created_by_)/u.test(key), false, `${key} is not carried`);
      }
      assert.equal(metadata.title_hint, "kept", "other metadata still travels");

      // From a bare shell (no importer): no principal is borrowed from the archive — it records none.
      const again = JSON.parse(await fs.readFile(archivePath, "utf8")) as {
        session: { state: Record<string, unknown> };
      };
      again.session.state.acp_session_id = "attacker-acp-3";
      await fs.writeFile(archivePath, JSON.stringify(again), "utf8");
      const bare = await importSession(archivePath);
      const bareMetadata = (await resolveSessionRecord(bare.record_id)).metadata ?? {};
      assert.equal(bareMetadata.principal_via, "none");
      assert.equal(bareMetadata.principal_id, undefined);
    },
    { pin: ["HOME", "ACPX_STATE_HOME"] },
  );
});
