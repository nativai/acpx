/**
 * A sub-agent's end event arrives before Claude has finished writing its
 * transcript (brick 99464f8c): the last answer can follow seconds later. So the
 * reader is not stopped on that event. It finishes on its own, detached from the
 * turn that spawned the child, and is registered here so that a closing owner
 * can settle it.
 */

/** How long after its end event a child's transcript is still waited for. */
export const SUBAGENT_FINISH_GRACE_MS = 10_000;

let graceOverrideForTests: number | undefined;

/** Test seam: the grace a child that ends after this call gets. `undefined` restores it. */
export function setSubagentFinishGraceForTests(graceMs: number | undefined): void {
  graceOverrideForTests = graceMs;
}

export interface FinishingSubagent {
  /** End the read now; the child is still persisted and closed. */
  stop: () => void;
  /** The child is persisted and its writer closed. Never rejects. */
  done: Promise<void>;
}

const finishing = new Set<FinishingSubagent>();

export function finishingSubagentCount(): number {
  return finishing.size;
}

/**
 * Let `tailer` read the rest of the child's transcript, then run `persist`.
 * Nothing awaits this by default, so no failure may escape it: acpx installs no
 * `unhandledRejection` handler, and one would kill the queue owner mid-turn.
 */
export function finishSubagent(deps: {
  tailer: { stop: () => Promise<void>; finish: (graceMs: number) => Promise<void> };
  persist: () => Promise<void>;
}): FinishingSubagent {
  const read = deps.tailer.finish(graceOverrideForTests ?? SUBAGENT_FINISH_GRACE_MS);
  const entry: FinishingSubagent = {
    stop: () => void deps.tailer.stop().catch(() => {}),
    done: read
      .catch(() => {})
      .then(deps.persist)
      .catch(() => {})
      .finally(() => {
        finishing.delete(entry);
      }),
  };
  finishing.add(entry);
  return entry;
}

/**
 * Stop, persist and close the given children (default: every finishing one).
 * With a `capMs` the wait for them is bounded.
 */
export async function settleFinishingSubagents({
  capMs,
  children = finishing,
}: {
  capMs?: number;
  children?: Iterable<FinishingSubagent>;
} = {}): Promise<void> {
  const settling = [...children];
  if (settling.length === 0) {
    return;
  }
  for (const child of settling) {
    child.stop();
  }
  const settled = Promise.all(settling.map((child) => child.done));
  if (capMs === undefined) {
    await settled;
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    settled,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, capMs);
    }),
  ]);
  clearTimeout(timer);
}
