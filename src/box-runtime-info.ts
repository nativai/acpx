import fs from "node:fs";

/**
 * Where a dev box's bootstrap writes its runtime record (`info.json`: the deployed
 * sha of every bootstrapped tool), newest location first.
 *
 * Since brick 04063316 the runtime lives on the control pod's home disk at
 * `/data/runtime`, off the NFS `/workspace`. There is deliberately NO
 * `/workspace/.runtime` fallback (brick 6d9f1a55): that tree is agent-creatable,
 * so a planted `info.json` there could feed a reader forged shas.
 */
export const BOX_RUNTIME_INFO_PATHS = [
  "/data/runtime/info.json",
] as const;

/**
 * The first candidate that exists; the newest location when none does (off-box, or
 * a pod without the runtime), so a reader reports "absent" against the current path.
 */
export function defaultBoxRuntimeInfoPath(
  exists: (candidate: string) => boolean = fs.existsSync,
): string {
  return BOX_RUNTIME_INFO_PATHS.find((candidate) => exists(candidate)) ?? BOX_RUNTIME_INFO_PATHS[0];
}
