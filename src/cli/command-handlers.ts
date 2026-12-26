import fs from "node:fs/promises";
import path from "node:path";
import type { SessionModelState } from "@agentclientprotocol/sdk";
import { Command, InvalidArgumentError } from "commander";
import { acpAdapterKind, resolveClaudeDefaultDisallowedTools } from "../acp/agent-command.js";
import {
  ATRIUM_OS_KEY,
  normaliseStoredChoice,
  type OsCreateInput,
  resolveOsChoiceForCreate,
  validateOsChoice,
} from "../acp/atrium-os.js";
import { resolveAcpxUiBaseUrl } from "../acp/auth-env.js";
import { isLegacyZedCodexAcpInvocation } from "../acp/codex-compat.js";
import { exitCodeForOutputErrorCode, normalizeOutputError } from "../acp/error-normalization.js";
import {
  assertForkAtIndexHonoured,
  acpxRoutesDepthMechanism,
  depthMechanismForAgentCommand,
  depthRequestUnroutableReason,
  harnessIdForAgentCommand,
  isDepthRequestRoutable,
  isHarnessId,
  resolveEffectiveForkIndex,
  resolveHarnessCapabilities,
} from "../acp/harness-capabilities.js";
import { locatePiSessionTranscript } from "../acp/harness-config-dir.js";
import { projectAdvertisedComposedModels } from "../acp/model-support.js";
import { resolveAgentNameFromCommand } from "../agent-registry.js";
import {
  type AdmissionTicket,
  admitCreate,
  declaredAdmissionClass,
} from "../capacity/admission.js";
import {
  findProfile,
  isSubscriptionProfileLocked,
  loadProfileRegistry,
  type ProfileEntry,
  type ProfileRegistry,
} from "../config/profiles.js";
import {
  findSubscription,
  isSubscriptionLocked,
  loadSubscriptionRegistry,
} from "../config/subscriptions.js";
import {
  AcpxOperationalError,
  AgentSpawnError,
  CapacityRefusedError,
  ProfileClassMismatchError,
  ProfileUnknownError,
  SessionNotFoundError,
  SourceTranscriptMissingError,
  SubscriptionChangeRequiresSwitchError,
  SubscriptionLockedError,
  SubscriptionUnknownError,
} from "../errors.js";
import { warmCatalogueInBackground } from "../models/catalogue-warm.js";
import {
  composeModelForSessionChange,
  validateSessionModelFlags,
} from "../models/model-slug-validation.js";
import { loadPermissionPolicySpec } from "../permission-policy.js";
import { inCallHomeMode } from "../pod/call-home.js";
import {
  createReplayMismatchError,
  createRequestFingerprint,
  createRequestMatches,
  fileArgumentDigests,
  forkSourceSleepingError,
  isRecordOnlyCreate,
} from "../pod/create-plan.js";
import { forkCompactFlagRefusal, forkCompactTextRefusal } from "../pod/fork-compact-rules.js";
import { readStreamText } from "../pod/read-stream-text.js";
import { admitRecordOnlyCreate } from "../pod/waiting-line.js";
import { publicReap, type ReapReport } from "../process-tree-reap.js";
import {
  mergePromptSourceWithText,
  parsePromptSource,
  promptToDisplayText,
  PromptInputValidationError,
  textPrompt,
} from "../prompt-content.js";
import { getResolvedProfile } from "../runtime/engine/account-seam.js";
import { isAutoSubscriptionSentinel } from "../runtime/engine/auto-subscription.js";
import { sessionOptionsFromRecord } from "../runtime/engine/session-options.js";
import {
  formatAccountSeamRepairResult,
  repairAccountSeamRecords,
} from "../session/account-seam-repair.js";
import { isBywaySessionRecord } from "../session/byway.js";
import {
  handoverBelowAlarmNote,
  readSeatContextAlarmLevel,
} from "../session/context-alarm-detector.js";
import { codexDefaultSource, isCodexDefaultRequest } from "../session/default-model.js";
import { exportSession } from "../session/export.js";
import { importSession } from "../session/import.js";
import { getDesiredConfigOptions } from "../session/mode-preference.js";
import { guardImplicitFable, resolveSpawnModelSource } from "../session/model-guard.js";
import { reportOperatorDiagnostic } from "../session/operator-diagnostic.js";
import {
  assertOutputStyleSupportedForRecord,
  OUTPUT_STYLE_CONFIG_ID,
} from "../session/output-style.js";
import {
  isArchivedRecord,
  isoNow,
  isTemplateRecord,
  listSessionIndexEntries,
  migrateTemplateSlugs,
  persistTemplateMark,
  matchesPruneSessionId,
  readSeatStore,
  rebuildSessionIndex,
  resolveSessionRecord,
  resolveTemplateSelector,
  seatBrickLinkFromRef,
  seatFromStore,
  sessionBaseDir,
  rollbackTemplateSlug,
  DeletionManifestWriteError,
  describeManifestFailure,
  manifestFailureRemedy,
  writeMetadataKeyOnFreshRecord,
  writeSessionRecord,
  writeSessionRecordWithLifecycle,
  normalizeName,
} from "../session/persistence.js";
import type { MigrateSlugsResult, TemplateRollbackResult } from "../session/persistence.js";
import { readIndexEntryFromDisk, type SessionIndexEntry } from "../session/persistence/index.js";
import {
  type PrincipalCreator,
  principalEntriesOf,
  withRecordedPrincipal,
  withSeatJoinPrincipal,
} from "../session/persistence/principal.js";
import { templateActorFromEnv } from "../session/persistence/template-actor.js";
import { SeatBrickReassignRequiredError, writeBrickLink } from "../session/seat-brick-write.js";
import { decideSessionBrick } from "../session/seat-brick.js";
import {
  SEAT_AUTO_NAME_KEY,
  seatDisplayName,
  seatNameFromStore,
  withoutSeatAutoName,
} from "../session/seat-display-name.js";
import { EXIT_CODES } from "../types.js";
import type {
  OutputFormat,
  OutputPolicy,
  PromptInput,
  SessionAgentContent,
  SessionRecord,
  SessionSetDepthResult,
  SessionUserContent,
  SetValidatedAgainst,
  PermissionPolicy,
} from "../types.js";
import {
  backgroundTasksField,
  backgroundTasksJson,
  backgroundTasksRefusal,
  closeRetryArgs,
  templateRetryArgs,
  emitLiveBackgroundTasksRefusal,
  evaluateBackgroundTaskGate,
  gateTaskContext,
  reportBackgroundTaskOutcome,
  reportOwnerRecycleReap,
  warnReapSurvivors,
  warnUncheckedBackgroundTasks,
  type BackgroundTasksJson,
} from "./background-task-gate.js";
import {
  assertBatchFileFlags,
  type BatchFileMember,
  BatchFileUsageError,
  parseBatchFile,
} from "./batch-file.js";
import type { ResolvedAcpxConfig } from "./config.js";
import {
  type CreateCwdResolution,
  cwdFlagIsExplicit,
  resolveCreateCwd,
  resolveCreateCwdFromFlags,
} from "./create-cwd.js";
import { queueFirstMessage, waitForAtriumBeforeCreate } from "./first-message.js";
import {
  hasExplicitPermissionModeFlag,
  parseHistoryLimit,
  resolveAgentInvocation,
  resolveGlobalFlags,
  resolveOutputPolicy,
  resolvePermissionMode,
  type ExecFlags,
  type GlobalFlags,
  type SessionsCopyFlags,
  type SessionsExportFlags,
  type PromptFlags,
  type SessionsImportFlags,
  type SessionsHistoryFlags,
  type SessionsListFlags,
  type SessionsNewFlags,
  type SessionsOwnerStatusFlags,
  type SessionsPruneFlags,
  type SessionsTemplateFlags,
  type SessionsCloseFlags,
  type SetConfigFlags,
  type StatusFlags,
} from "./flags.js";
import {
  type MessageLedgerKind,
  resolveLedgerCaller,
  withMessageLedger,
} from "./message-ledger.js";
import { modeAdvisoryLine } from "./mode-advisory.js";
import { emitJsonResult } from "./output/json-output.js";
// Type-only, so the render module stays lazily imported at runtime.
import type { FirstTurnOutcome, PruneRefusal, PruneScope } from "./output/render.js";
import {
  atriumDownRefusalLine,
  decideAgentPromptRoute,
  deliveredDirectlyLine,
  type MessageRouteAnswer,
  CALL_HOME_WAIT_MODE_LINE,
  ROUTED_WAIT_MODE_LINE,
  routedPromptLine,
} from "./prompt-routing.js";
import type { CloserTaskContext, QueueOwnerRecoveryResult } from "./queue/lease-store.js";
import { type MemberTaskOptions, parseMemberTaskOptions } from "./queue/messages.js";
import { runRoutedPrompt, type RoutedPromptOutcome } from "./routed-prompt.js";
import {
  addressedSeatIdFromSelector,
  NoSessionError,
  noSessionIdMessage,
  parseSeatIdFromUrl,
  parseSessionIdFromUrl,
  requireExplicitSessionRecord,
  resolveExplicitSessionRecord,
  resolveSeatActiveHolder,
  resolveSessionTargetSelector,
} from "./session-selector.js";
import type { LiveBackgroundTask } from "./session/background-task-tracker.js";
import {
  maybeStampBrickLink,
  resolveBrickFlagRef,
  warnIfBrickDoesNotResolve,
} from "./session/brick-link.js";
import { type BywayCloseRefusal, bywayCloseRefusal } from "./session/byway-close-guard.js";
import { recordReadsClosed } from "./session/close-record-state.js";
import type { SessionListResult } from "./session/contracts.js";
import { composeForkDivergenceNotice } from "./session/fork-handoff.js";
import { HANDOVER_FROM_KEY, type PreparedHolder } from "./session/handover.js";
import {
  applyBrickFlag,
  withInheritedBrick,
  withInheritedAgentCommand,
  withInheritedModel,
  withInheritedProfile,
  withInheritedOutputStyle,
  withInheritedReasoningEffort,
  withJoinSeatAutoName,
  withInheritedWorktree,
} from "./session/inherited-metadata.js";
import { refuseCloseOverOpenPersonRequests } from "./session/open-person-requests-guard.js";
import { refuseWakeWhilePodNotGone } from "./session/pod-wake-guard.js";
import { validateSessionMetadataValue } from "./session/session-metadata.js";
import type {
  SetParentRefusalCode,
  SetParentResult,
  SetParentTarget,
} from "./session/session-reparent.js";
import {
  fromParentFlags,
  isSuccession,
  refuseFromWithTemplate,
  resolveFromSessionRecord,
  seatToJoin,
  skippedFromOptionsNote,
  withFromOptions,
} from "./session/sessions-new-from.js";
import {
  accountChangeIsGated,
  assertWhenTasksEndAllowed,
  gateSetterChange,
  modelRouteChangeIsGated,
  outputStyleChangeIsGated,
  reportSetterBackgroundTasks,
} from "./setter-background-task-gate.js";
import {
  resolveMarkOwner,
  resolveRollbackKey,
  softRetract,
  templateAgentName,
  templateBlockResultFields,
  visibleTemplateRecords,
} from "./template-owner-support.js";

type SessionModule = typeof import("../session/session.js");
type OutputModule = typeof import("./output/output.js");
type OutputRenderModule = typeof import("./output/render.js");

let sessionModulePromise: Promise<SessionModule> | undefined;
let outputModulePromise: Promise<OutputModule> | undefined;
let outputRenderModulePromise: Promise<OutputRenderModule> | undefined;

function loadSessionModule(): Promise<SessionModule> {
  sessionModulePromise ??= import("../session/session.js");
  return sessionModulePromise;
}

function loadOutputModule(): Promise<OutputModule> {
  outputModulePromise ??= import("./output/output.js");
  return outputModulePromise;
}

function loadOutputRenderModule(): Promise<OutputRenderModule> {
  outputRenderModulePromise ??= import("./output/render.js");
  return outputRenderModulePromise;
}

async function readPromptInputFromStdin(): Promise<string> {
  return await readStreamText(process.stdin);
}

async function readPrompt(
  promptParts: string[],
  filePath: string | undefined,
  cwd: string,
): Promise<import("../types.js").PromptInput> {
  try {
    if (filePath) {
      return await readPromptFromFile(filePath, cwd, promptParts);
    }

    const joined = promptParts.join(" ").trim();
    if (joined.length > 0) {
      return textPrompt(joined);
    }

    if (process.stdin.isTTY) {
      throw new InvalidArgumentError(
        "Prompt is required (pass as argument, --file, or pipe via stdin)",
      );
    }

    const prompt = parsePromptSource(await readPromptInputFromStdin());
    if (prompt.length === 0) {
      throw new InvalidArgumentError("Prompt from stdin is empty");
    }

    return prompt;
  } catch (error) {
    if (error instanceof PromptInputValidationError) {
      throw new InvalidArgumentError(error.message);
    }
    throw error;
  }
}

async function readPromptFromFile(
  filePath: string,
  cwd: string,
  promptParts: string[],
): Promise<import("../types.js").PromptInput> {
  const source =
    filePath === "-"
      ? await readPromptInputFromStdin()
      : await fs.readFile(path.resolve(cwd, filePath), "utf8");
  const prompt = mergePromptSourceWithText(source, promptParts.join(" "));
  if (prompt.length === 0) {
    throw new InvalidArgumentError("Prompt from --file is empty");
  }
  return prompt;
}

function applyPermissionExitCode(result: {
  permissionStats: {
    requested: number;
    approved: number;
    denied: number;
    cancelled: number;
  };
}): void {
  const stats = result.permissionStats;
  const deniedOrCancelled = stats.denied + stats.cancelled;

  if (stats.requested > 0 && stats.approved === 0 && deniedOrCancelled > 0) {
    process.exitCode = EXIT_CODES.PERMISSION_DENIED;
  }
}

function maybeEmitQuietPermissionUnavailable(params: {
  result: Parameters<typeof applyPermissionExitCode>[0];
  outputPolicy: OutputPolicy;
  nonInteractivePermissions?: string;
}): void {
  const stats = params.result.permissionStats;
  if (
    params.outputPolicy.format === "quiet" &&
    params.nonInteractivePermissions === "fail" &&
    stats.requested > 0 &&
    stats.approved === 0 &&
    stats.denied + stats.cancelled > 0
  ) {
    process.stderr.write("Permission prompt unavailable in non-interactive mode\n");
  }
}

function resolveCompatibleConfigId(agent: { agentCommand: string }, configId: string): string {
  if (isLegacyZedCodexAcpInvocation(agent.agentCommand) && configId === "thought_level") {
    return "reasoning_effort";
  }
  return configId;
}

// Thinking-depth config options. These are the ones that suffer the warm-owner
// revert (the owner binds reasoningEffort at spawn and re-asserts it every turn),
// so the CLI `set` verb recycles the owner for them to make the change bind on
// the next turn (W13-24). Other config options keep the live/direct-apply path.
function isDepthConfigOption(configId: string): boolean {
  return configId === "effort" || configId === "reasoning_effort";
}

// brick://874fee67 §4.2 #40 — enumerate the output styles an agent offers, for a
// caller (acpx-ui's create dialog) that has no session yet.
//
// Genuinely cheap: the harness returns `available_output_styles` in its
// `initialize` handshake, BEFORE any prompt — no auth, no tokens, no turn. It
// also returns CUSTOM and house styles, which no filesystem scan could produce
// for the built-ins.
export async function handleListOutputStyles(
  explicitAgentName: string | undefined,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const { listAgentOutputStyles } = await loadSessionModule();
  const result = await listAgentOutputStyles({
    agentCommand: agent.agentCommand,
    agentName: agent.agentName,
    cwd: globalFlags.cwd,
    mcpServers: config.mcpServers,
    authCredentials: config.auth,
    authPolicy: globalFlags.authPolicy,
    timeoutMs: globalFlags.timeout,
    verbose: globalFlags.verbose,
    sessionId: resolveSessionTargetSelector({ flags, command }).sessionId,
  });
  if (
    emitJsonResult(globalFlags.format, {
      action: "output_styles_list",
      agent: agent.agentName,
      supported: result.supported,
      current: result.current ?? null,
      available: result.available,
      ...recordSourceFields(result),
    })
  ) {
    return;
  }
  if (!result.supported) {
    process.stderr.write(`[acpx] agent "${agent.agentName}" does not support output styles\n`);
    return;
  }
  for (const style of result.available) {
    process.stdout.write(`${style === result.current ? "* " : "  "}${style}\n`);
  }
}

// brick 574b137e — the adapter's advertised model catalogue, for a caller with no
// session (acpx-ui's model picker). Same transient open/read/close as
// `output-styles`: `initialize` + `session/new`, no prompt, no tokens, and NO
// acpx session record — so a catalogue read is never a session-store write.
// `--profile` selects the account the adapter authenticates as (a ChatGPT
// profile's CODEX_HOME); `acpxRecordId: ""` is the transient-spawn marker the
// client already treats as "no record to write" (`resolveBrickContext`).
export async function handleModelCatalogue(
  explicitAgentName: string | undefined,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const { models, served } = await readModelAdvertisement(agent.agentCommand, globalFlags, config);
  const families = models ? projectAdvertisedComposedModels(models) : [];
  if (
    emitJsonResult(globalFlags.format, {
      action: "model_catalogue",
      agent: agent.agentName,
      currentModelId: printedCurrentModelId(models, served),
      advertisedModelCatalogue: advertisedCatalogue(families),
      ...recordSourceFields(served),
    })
  ) {
    return;
  }
  for (const family of families) {
    process.stdout.write(`${family.family}: ${family.efforts.join(", ")}\n`);
  }
}

/**
 * The adapter's model advertisement: from a session record where probes are served from records
 * (A10: the control pod in pod mode — no bridge), else a transient session as always.
 */
async function readModelAdvertisement(
  agentCommand: string,
  globalFlags: ReturnType<typeof resolveGlobalFlags>,
  config: ResolvedAcpxConfig,
): Promise<{
  models: SessionModelState | undefined;
  served:
    | {
        source: string;
        recordId: string;
        adapterMatch: string;
        recordLastUsedAt: string;
        recordAgentStartedAt?: string;
      }
    | undefined;
}> {
  const fromRecords = await modelCatalogueFromRecords(agentCommand, globalFlags.profile);
  if (fromRecords) {
    return {
      models: fromRecords.models,
      served: {
        source: "records",
        recordId: fromRecords.recordId,
        adapterMatch: fromRecords.adapterMatch,
        recordLastUsedAt: fromRecords.recordLastUsedAt,
        recordAgentStartedAt: fromRecords.recordAgentStartedAt,
      },
    };
  }
  const { readTransientAdvertisement } = await import("../acp/transient-advertisement.js");
  const { models } = await readTransientAdvertisement({
    agentCommand,
    cwd: globalFlags.cwd,
    authCredentials: config.auth,
    authPolicy: globalFlags.authPolicy,
    timeoutMs: globalFlags.timeout,
    verbose: globalFlags.verbose,
    ...(globalFlags.profile
      ? {
          sessionContext: {
            acpxRecordId: "",
            profileId: globalFlags.profile,
            seatNameGeneric: false,
          },
        }
      : {}),
  });
  return { models, served: undefined };
}

/**
 * `null` where the transient path answers `null`: a record without a current model reads as `""` in the
 * state built from it, which must not reach the JSON as an empty-string id (TE F-D).
 */
function printedCurrentModelId(
  models: SessionModelState | undefined,
  served: unknown,
): string | null {
  const id = models?.currentModelId ?? null;
  return served !== undefined && id === "" ? null : id;
}

/** A10 (additive JSON fields): present only when the answer was served from a session record. */
function recordSourceFields(
  served:
    | {
        source?: string;
        recordId?: string;
        adapterMatch?: string;
        recordLastUsedAt?: string;
        recordAgentStartedAt?: string;
      }
    | undefined
    | false,
): Record<string, string> {
  return served
    ? {
        ...(served.source ? { source: served.source } : {}),
        ...(served.recordId ? { record_id: served.recordId } : {}),
        ...(served.adapterMatch ? { adapter_match: served.adapterMatch } : {}),
        ...(served.recordLastUsedAt ? { record_last_used_at: served.recordLastUsedAt } : {}),
        ...(served.recordAgentStartedAt
          ? { record_agent_started_at: served.recordAgentStartedAt }
          : {}),
      }
    : {};
}

/**
 * A10: the model list of a harness, from the newest session record that carries one — only where
 * probes are served from records (the control pod in pod mode); `undefined` everywhere else.
 * Throws `RecordsCannotAnswerError` there when no record can answer (the placement step routes to
 * the utility pod before this is reached).
 */
async function modelCatalogueFromRecords(
  agentCommand: string,
  profile: string | undefined,
): Promise<
  | {
      models: SessionModelState;
      recordId: string;
      adapterMatch: "exact" | "harness";
      recordLastUsedAt: string;
      recordAgentStartedAt: string | undefined;
    }
  | undefined
> {
  const records = await import("../pod/probe-records.js");
  if (!records.probesServedFromRecordsHere()) {
    return undefined;
  }
  const found = await records.newestRecordAdvertisement({
    agentCommand,
    need: "available_models",
    ...(profile ? { profile } : {}),
  });
  if (!found) {
    throw new records.RecordsCannotAnswerError("a model list for this agent");
  }
  return {
    models: {
      currentModelId: found.currentModelId ?? "",
      availableModels: found.availableModels.map((modelId) => ({ modelId, name: modelId })),
    },
    recordId: found.recordId,
    adapterMatch: found.match,
    recordLastUsedAt: found.lastUsedAt,
    recordAgentStartedAt: found.agentStartedAt,
  };
}

/** The `status` JSON shape (`advertisedModelCatalogue`), so one parser reads both. */
function advertisedCatalogue(families: ReturnType<typeof projectAdvertisedComposedModels>) {
  return families.length > 0
    ? {
        source: "acp" as const,
        availability: "adapter-advertised" as const,
        accountAllowed: null,
        models: families,
      }
    : null;
}

function resolveRequestedOutputPolicy(globalFlags: {
  format: OutputFormat;
  jsonStrict?: boolean;
  suppressReads?: boolean;
}): OutputPolicy {
  return {
    ...resolveOutputPolicy(globalFlags.format, globalFlags.jsonStrict === true),
    suppressReads: globalFlags.suppressReads === true,
  };
}

type ResolvedAgentInvocation = ReturnType<typeof resolveAgentInvocation>;

function sessionOptionsFromGlobalFlags(
  globalFlags: GlobalFlags,
): NonNullable<Parameters<SessionModule["createSession"]>[0]["sessionOptions"]> {
  const unifiedSelection = globalFlags.profile ?? globalFlags.subscription;
  return {
    model: globalFlags.model,
    // brick://ab3bf660 (W7-L12): `--model` on THIS command line IS the explicit
    // signal. Stamping the provenance here — paired with the value it describes,
    // at the one place the flag is read — is what lets the apply-tier belt tell an
    // operator-named Fable from an inherited one. Without it the belt could only
    // consult the RECORD's stored provenance, which on a prompt to an existing
    // session is the STALE creation-time value ("inherited"), and a prompt-line
    // `--model fable` was silently force-redirected to opus. Undefined when no
    // flag was passed, so `mergeSessionOptions` falls back to the stored pair.
    modelSource: globalFlags.model?.trim() ? "explicit" : undefined,
    allowedTools: globalFlags.allowedTools,
    disallowedTools: globalFlags.disallowedTools,
    skills: globalFlags.skills,
    maxTurns: globalFlags.maxTurns,
    systemPrompt: globalFlags.systemPrompt,
    profile: unifiedSelection,
    reasoningEffort: globalFlags.reasoningEffort,
    outputStyle: globalFlags.outputStyle,
    floorHard: globalFlags.floorHard,
  };
}

function validateExplicitSubscriptionFlag(globalFlags: GlobalFlags): void {
  const subscriptionId = globalFlags.subscription?.trim();
  if (!subscriptionId || isAutoSubscriptionSentinel(subscriptionId)) {
    // `auto` is the automatic-selection sentinel, not a registry id — it is
    // resolved to a concrete id at the creation seam, so it must not be
    // rejected here as unknown.
    return;
  }

  const registry = loadSubscriptionRegistry();
  const subscription = findSubscription(subscriptionId, registry);
  if (subscription) {
    if (isSubscriptionLocked(subscription, registry)) {
      throw new SubscriptionLockedError(subscriptionId);
    }
    return;
  }

  throw new SubscriptionUnknownError(
    subscriptionId,
    registry.subscriptions.map((entry) => entry.id),
  );
}

function validateExplicitProfileFlag(globalFlags: GlobalFlags): void {
  const profileId = globalFlags.profile?.trim();
  if (!profileId) {
    return;
  }
  const registry = loadProfileRegistry();
  const profile = findProfile(profileId, registry);
  if (profile && isSubscriptionProfileLocked(profile, registry)) {
    throw new SubscriptionLockedError(profileId);
  }
}

function validateExplicitCredentialFlags(globalFlags: GlobalFlags): void {
  validateExplicitSubscriptionFlag(globalFlags);
  validateExplicitProfileFlag(globalFlags);
}

function selectionIsLocked(selection: string | undefined): boolean {
  const id = selection?.trim();
  if (!id) {
    return false;
  }
  const profileRegistry = loadProfileRegistry();
  const profile = findProfile(id, profileRegistry);
  if (profile && isSubscriptionProfileLocked(profile, profileRegistry)) {
    return true;
  }
  const subscriptionRegistry = loadSubscriptionRegistry();
  const subscription = findSubscription(id, subscriptionRegistry);
  return subscription !== undefined && isSubscriptionLocked(subscription, subscriptionRegistry);
}

function assertProfileUnlocked(profile: ProfileEntry, registry: ProfileRegistry): void {
  if (isSubscriptionProfileLocked(profile, registry)) {
    throw new SubscriptionLockedError(profile.id);
  }
}

function existingSessionSubscriptionLabel(record: SessionRecord): string {
  return record.acpxRecordId;
}

function switchSubscriptionCommand(
  record: SessionRecord,
  agentName: string,
  requested: string,
): string {
  return `acpx ${agentName} set subscription ${requested} --session-id ${record.acpxRecordId}`;
}

type EffectiveSubscriptionSelection = {
  id?: string;
  account?: string;
};

async function resolveEffectiveSubscriptionSelection(
  id: string | undefined,
): Promise<EffectiveSubscriptionSelection> {
  const trimmed = id?.trim();
  if (!trimmed) {
    return {};
  }
  const profile = await getResolvedProfile(trimmed);
  return {
    id: trimmed,
    account: profile?.account,
  };
}

async function effectiveRecordedSubscriptionSelection(
  record: SessionRecord,
): Promise<EffectiveSubscriptionSelection> {
  const sessionOptions = record.acpx?.session_options;
  const profile = sessionOptions?.profile?.trim();
  if (profile) {
    return await resolveEffectiveSubscriptionSelection(profile);
  }
  return await resolveEffectiveSubscriptionSelection(sessionOptions?.subscription);
}

function subscriptionSelectionsMatch(
  current: EffectiveSubscriptionSelection,
  requested: EffectiveSubscriptionSelection,
): boolean {
  if (!current.id || !requested.id) {
    return false;
  }
  if (current.id === requested.id) {
    return true;
  }
  return current.account !== undefined && current.account === requested.account;
}

async function assertExplicitSubscriptionMatchesExistingSession(params: {
  globalFlags: GlobalFlags;
  record: SessionRecord;
  agentName: string;
}): Promise<void> {
  const requested = params.globalFlags.subscription?.trim();
  if (!requested) {
    return;
  }

  const [current, requestedSelection] = await Promise.all([
    effectiveRecordedSubscriptionSelection(params.record),
    resolveEffectiveSubscriptionSelection(requested),
  ]);
  if (subscriptionSelectionsMatch(current, requestedSelection)) {
    return;
  }

  throw new SubscriptionChangeRequiresSwitchError({
    sessionLabel: existingSessionSubscriptionLabel(params.record),
    currentSubscription: current.id,
    requestedSubscription: requested,
    switchCommand: switchSubscriptionCommand(params.record, params.agentName, requested),
  });
}

/**
 * ⚠️ THESE TWO WARNINGS DISPATCH ON THE CAPABILITY DESCRIPTOR, NOT ON THE AGENT
 * NAME. Do not "simplify" either back to `name === "claude"`; that is the defect, not the style (CONCEPTION §9.1, §2.5, row
 * `G1-WRN-01`).
 *
 * The name gate was wrong in both directions simultaneously. The APPLY path is
 * already capability-gated — `persistAndApplyRequestedEffort` requires an
 * advertised `effort` config option (`src/session/config-option-application.ts:252`)
 * — so a harness that DOES advertise one had the value applied and was told on
 * stderr that it had been ignored. The message contradicted the behaviour, which
 * is worse than either alone: a user who believes the warning stops using a flag
 * that works, and a user who believes the behaviour stops trusting the warnings.
 *
 * An agent name the descriptor does not know keeps warning. That is the
 * fail-safe direction here — acpx has no evidence it can route depth to an
 * unknown adapter, and the cost of a spurious warning is a line of stderr,
 * against a silent no-op for the other choice.
 */
function warnReasoningEffortNotRoutable(
  globalFlags: GlobalFlags,
  effectiveAgentName: string,
  /**
   * ⚠️ S3: on the CREATE path a `compose-into-id` harness now DOES honour the
   * flag — the rung is composed into the model id (`gpt-5.6-sol` + `high` →
   * `gpt-5.6-sol[high]`), so the value is not ignored and saying so would be the
   * very contradiction this comment block was written about: measured
   * 2026-09-04, `acpx --model gpt-5.6-sol --reasoning-effort high codex sessions
   * new` printed "is ignored for agent codex" and then created the session on
   * `gpt-5.6-sol[high]`.
   *
   * It stays a warning everywhere else, and that is not an oversight: a LIVE
   * depth change on codex really is a no-op (no advertised `effort` option,
   * MAP §4.4), and with no `--model` to compose into there is nothing for the
   * rung to ride on either.
   */
  composedIntoModelId = false,
): void {
  if (!globalFlags.reasoningEffort || globalFlags.jsonStrict) {
    return;
  }
  if (composedIntoModelId) {
    return;
  }
  if (isHarnessId(effectiveAgentName) && isDepthRequestRoutable(effectiveAgentName)) {
    return;
  }
  const reason = isHarnessId(effectiveAgentName)
    ? depthRequestUnroutableReason(effectiveAgentName)
    : "acpx has no declared thinking-depth mechanism for it";
  process.stderr.write(
    `[acpx] --reasoning-effort is ignored for agent "${effectiveAgentName}": ${reason}\n`,
  );
}

/**
 * Whether `--reasoning-effort` will actually be honoured on the CREATE path by
 * being composed into the model id.
 *
 * Descriptor, never the agent name — the same rule the two warnings above are
 * built on. Both terms are required: the harness must fuse depth into the id,
 * AND a `--model` must be present for the rung to ride on.
 */
function effortWillBeComposedIntoModelId(
  agentCommand: string | undefined,
  model: string | undefined,
): boolean {
  return (
    depthMechanismForAgentCommand(agentCommand) === "compose-into-id" && Boolean(model?.trim())
  );
}

// brick://874fee67: sibling of the above, on the same descriptor rule.
// `--output-style` is meaningful only for a harness that ADVERTISES an
// `outputStyle` config option, which is what `supportsOutputStyles` records
// (claude today; zero `outputStyle` references in codex-acp, and it
// is not a Pi concept at all — I2 R11). Never an error,
// and never a write: the `advertisesConfigOption` gate in the apply path
// enforces that independently.
function warnOutputStyleNotSupported(globalFlags: GlobalFlags, effectiveAgentName: string): void {
  if (!globalFlags.outputStyle || globalFlags.jsonStrict) {
    return;
  }
  if (
    isHarnessId(effectiveAgentName) &&
    resolveHarnessCapabilities(effectiveAgentName).supportsOutputStyles
  ) {
    return;
  }
  process.stderr.write(
    `[acpx] --output-style is ignored for agent "${effectiveAgentName}": ` +
      `it advertises no outputStyle config option\n`,
  );
}

async function resolvePermissionPolicyFromFlags(
  globalFlags: GlobalFlags,
): Promise<PermissionPolicy | undefined> {
  try {
    return await loadPermissionPolicySpec(globalFlags.permissionPolicy, globalFlags.cwd);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InvalidArgumentError(`Invalid permission policy: ${message}`);
  }
}

// The parent identity resolved from flags/env: its bare id (for parent_session_id
// linkage + local record lookup) and, when known, its FULL url (host+id). The url
// is preserved verbatim so a cross-box parent keeps its real host (FW-19); a bare
// --parent-id has no url (same-box, derived from the local base url downstream).
// `seatId` is set when the parent was given as a SEAT (`--parent-seat`, or a
// `--parent-session-url` carrying `?seat=`): `id` is then that seat's ACTIVE holder at
// creation, and the seat is recorded beside it. `label` names the flag for refusals.
type ParentSessionRef = {
  id: string;
  url?: string;
  fromUrlFlag: boolean;
  seatId?: string;
  label: string;
};

// The minimal flag shape the parent resolver reads. Both `SessionsNewFlags` and
// `SessionsCopyFlags` carry `--parent-seat`/`--parent-session-url`/`--parent-id`, so the
// shared resolver accepts either (used by plain `new` and by the copy/template path).
type ParentFlagSource = { parentSessionUrl?: string; parentId?: string; parentSeat?: string };

/**
 * ⚠️ `allowEnvFallback: false` IS A SAFETY GATE, NOT A TIDINESS OPTION. The env
 * fallback below is right for a SPAWN (a child inherits its spawner) and wrong for
 * `sessions set-parent`, where it would mean an agent running the verb with a
 * typo'd flag SILENTLY ADOPTS THE CHILD ITSELF. Measured on the rig for this brick:
 * `sessions new`/`copy` already do exactly this and it produced real orphan parent
 * edges nobody noticed, because nothing in the output says so. `set-parent` with no
 * parent flag is a usage error, never an env-derived default.
 */
//
// 🛑 A PARENT FLAG THAT WAS GIVEN IS HONOURED OR REFUSED — NEVER REPLACED BY ENV (hole #1,
// P5-SEAT-VERIFY). `--parent-session-url ?seat=…` used to miss `parseSessionIdFromUrl`, fall
// through, and record the CALLER's `ACPX_SESSION_URL` as the parent at rc 0 — a wrong
// parent nothing reported. The env fallback applies only when NO parent flag was passed.
async function resolveParentSessionRefFromFlagOrEnv(
  flags: ParentFlagSource,
  options: { allowEnvFallback?: boolean } = {},
): Promise<ParentSessionRef | undefined> {
  const given = givenParentFlags(flags);
  if (given.seat) {
    return await parentSessionRefFromSeatFlag(given.seat, given);
  }
  // --parent-session-url <url> wins over --parent-id <uuid>; both override env.
  if (given.url) {
    return await parentSessionRefFromUrlFlag(given.url);
  }
  if (given.id) {
    return { id: given.id, fromUrlFlag: false, label: "--parent-id" };
  }
  return options.allowEnvFallback === false ? undefined : parentSessionRefFromEnv();
}

function givenParentFlags(flags: ParentFlagSource): { seat?: string; url?: string; id?: string } {
  return {
    seat: flags.parentSeat?.trim() || undefined,
    url: flags.parentSessionUrl?.trim() || undefined,
    id: flags.parentId?.trim() || undefined,
  };
}

async function parentSessionRefFromSeatFlag(
  seat: string,
  others: { url?: string; id?: string },
): Promise<ParentSessionRef> {
  if (others.url || others.id) {
    throw new InvalidArgumentError(
      "--parent-seat cannot be combined with --parent-session-url or --parent-id — pass one parent",
    );
  }
  return await parentSessionRefFromSeat("--parent-seat", seat);
}

// `?seat=` → that seat's active holder; `?session=` → that session; neither → refused.
async function parentSessionRefFromUrlFlag(flagUrl: string): Promise<ParentSessionRef> {
  if (parseSeatIdFromUrl(flagUrl) !== undefined) {
    return await parentSessionRefFromSeat("--parent-session-url", flagUrl);
  }
  const id = parseSessionIdFromUrl(flagUrl);
  if (!id) {
    throw new InvalidArgumentError(
      `--parent-session-url must carry ?session=<id> or ?seat=<id>, got ${JSON.stringify(flagUrl)}`,
    );
  }
  return { id, url: flagUrl, fromUrlFlag: true, label: "--parent-session-url" };
}

// A SEAT as parent: its ACTIVE holder at creation, with the seat recorded beside it. Same-box
// only — a seat on another box does not resolve here and is refused, never guessed.
async function parentSessionRefFromSeat(label: string, value: string): Promise<ParentSessionRef> {
  const { seatId, holderId } = await resolveSeatActiveHolder(label, value);
  return { id: holderId, fromUrlFlag: false, seatId, label };
}

// Env fallback: ACPX_SESSION_URL is the spawning agent's OWN url (its real host).
// Preserve the full url so an agent on box A spawning a child on box B records A's
// host as the parent identity, not B's local base url.
function parentSessionRefFromEnv(): ParentSessionRef | undefined {
  const envUrl = process.env.ACPX_SESSION_URL?.trim();
  const envFromUrl = parseSessionIdFromUrl(envUrl);
  return envFromUrl
    ? { id: envFromUrl, url: envUrl, fromUrlFlag: false, label: "ACPX_SESSION_URL" }
    : undefined;
}

type ResolvedParentSession = {
  acpxRecordId: string;
  /** Full parent url (host+id) for cross-machine lineage, when known. (FW-19) */
  sessionUrl?: string;
  /**
   * The parent's seat id (C3/D-B1-9, brick 5ad22d5d) — set only when the
   * parent record was resolved LOCALLY (same-box; see the SessionNotFoundError
   * branch in resolveAndValidateParentSessionId below, which only ever learns
   * a cross-box parent's URL, never its record). Feeds ACPX_PARENT_SEAT_URL;
   * absent means "unknown", never "no seat".
   */
  seatId?: string;
  brick?: string;
  subscription?: string;
  profile?: string;
  agentCommand?: string;
  model?: string;
  /** Brick 28964dd8 — `model`'s stored provenance; read only when this is a succession. */
  modelSource?: string;
  effort?: string;
  /**
   * brick://874fee67 — the parent's DURABLE `session_options.output_style`.
   * Deliberately NOT `desired_config_options.outputStyle` (which is where
   * `effort` above is snapshotted from): for output style the durable field is
   * the settled truth and the live layer can be mid-flight (design #33).
   */
  outputStyle?: string;
  /**
   * The parent's `principal_*` metadata (brick b0968426): `{}` for a local record that predates the keys,
   * absent for a cross-box parent whose record is not here. Read only by `withRecordedPrincipal`.
   */
  principal?: Record<string, string>;
  /**
   * P3a §2.1 rule 3 — the parent's stored OS choice: `null` for a LOCAL record that stores none
   * (= default), absent for a cross-box parent whose record is not here (rule 4 then applies).
   */
  os?: string | null;
};

// Snapshot the parent record's inheritable fields. Agent-type + model + effort
// inheritance is gated on sameAgentAsParent in buildSessionStartOptions; effort
// is the persisted desired intent (the single source of truth — the live
// config_options snapshot can be stale).
// eslint-disable-next-line complexity -- explicit optional-field projection keeps inheritance reviewable
async function parentInheritableFields(parent: SessionRecord): Promise<ResolvedParentSession> {
  const sessionOptions = parent.acpx?.session_options;
  return {
    acpxRecordId: parent.acpxRecordId,
    seatId: parent.seatId,
    // The parent's DECIDED brick (its seat's), never its raw `metadata.brick` cache — a child
    // into a new seat must not inherit a stale copy (fb1a7a9c).
    brick: (await decideSessionBrick(parent, sessionBaseDir()))?.ref,
    subscription: sessionOptions?.subscription,
    profile: sessionOptions?.profile,
    agentCommand: parent.agentCommand,
    model: sessionOptions?.model,
    modelSource: sessionOptions?.model_source,
    effort: parent.acpx?.desired_config_options?.effort,
    outputStyle: sessionOptions?.output_style,
    principal: principalEntriesOf(parent.metadata) ?? {},
    os: parent.metadata?.[ATRIUM_OS_KEY] ?? null,
  };
}

/**
 * P3a §2 — fold the creation precedence (`resolveOsChoiceForCreate`) into a create's metadata:
 * `atrium_os` is SET to the result, or ABSENT for default. Every caller-supplied `atrium_os*` key is
 * dropped first — `--metadata atrium_os=…` would bypass validation, and the observation keys are
 * acpx-owned (§5). A `--os` refusal throws `InvalidArgumentError` (exit 2) before anything is created;
 * the rule-4 and template notes go to stderr.
 */
function withOsChoice(
  metadata: Record<string, string> | undefined,
  input: OsCreateInput,
): Record<string, string> | undefined {
  const resolution = resolveOsChoiceForCreate(input);
  if (!resolution.ok) {
    throw new InvalidArgumentError(resolution.reason);
  }
  for (const warning of resolution.warnings) {
    process.stderr.write(`${warning}\n`);
  }
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata ?? {})) {
    if (!key.startsWith(ATRIUM_OS_KEY)) {
      next[key] = value;
    }
  }
  if (resolution.choice !== undefined) {
    next[ATRIUM_OS_KEY] = resolution.choice;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** A `sessions new`'s precedence input (§2.2): `--from` is a successor (rule 2), else the caller (rule 3). */
function newSessionOsInput(
  flags: SessionsNewFlags,
  from: SessionRecord | undefined,
  inherit: ResolvedParentSession | undefined,
): OsCreateInput {
  return from
    ? {
        explicit: flags.os,
        creation: "successor",
        sourceChoice: from.metadata?.[ATRIUM_OS_KEY] ?? null,
      }
    : { explicit: flags.os, creation: "plain", parentChoice: inherit?.os };
}

/** §2.1: a template copy ⇔ `--from-template`, a `template_source` marker, or a template-record source. */
function isTemplateCopy(
  flags: SessionsCopyFlags,
  source: SessionRecord,
  requireTemplate: boolean,
): boolean {
  return (
    requireTemplate || flags.metadata?.template_source !== undefined || isTemplateRecord(source)
  );
}

/**
 * A copy's precedence input (§2.2): a template copy takes the CALLER (rule 3) and is checked against the
 * template's own choice (m1); a fork / copy / by-the-way takes the SOURCE (rule 2).
 */
function copyOsInput(
  flags: SessionsCopyFlags,
  source: SessionRecord,
  caller: ResolvedParentSession | undefined,
  requireTemplate: boolean,
): OsCreateInput {
  const sourceChoice = source.metadata?.[ATRIUM_OS_KEY] ?? null;
  if (isTemplateCopy(flags, source, requireTemplate)) {
    return {
      explicit: flags.os,
      creation: "template",
      parentChoice: caller?.os,
      template: { id: source.acpxRecordId, choice: sourceChoice },
    };
  }
  return {
    explicit: flags.os,
    creation: flags.ephemeral === true ? "byway" : "copy",
    sourceChoice,
  };
}

/**
 * The first holder of `seatId` as a principal creator (brick 509d3884 O1): its record id and the
 * `principal_*` entries of its RECORD. Lowest ordinal wins; a holder that has none yet (a prepared
 * successor) is not a candidate. `undefined` when the seat has no numbered holder. A scan over the index,
 * run only when a session is created INTO a seat — a rare, operator-or-handover path.
 *
 * ⚠️ DO NOT "SIMPLIFY" THIS BACK TO THE INDEX ENTRY'S `principal` (brick d7a3c4d2). An acpx that predates the
 * principal projection (b9c4a3d4 and older) rewrites the WHOLE index on every write and drops `principal` from
 * every entry, so while such an owner lives the entry reads "no principal" for a first holder whose record has
 * one — and the successor's recorded principal is write-once, so the loss would be permanent. The record is the
 * truth: one read, here, on this rare path. The entry is used only when the record cannot be read.
 * `test/principal-spawn-paths.test.ts` ("an index stripped by a pre-principal acpx") is the guard.
 */
async function firstHolderOfSeat(seatId: string): Promise<PrincipalCreator | undefined> {
  let first: { ordinal: number; entry: SessionIndexEntry } | undefined;
  for (const entry of await listSessionIndexEntries()) {
    if (entry.seatId !== seatId || entry.holderOrdinal === undefined) {
      continue;
    }
    if (first === undefined || entry.holderOrdinal < first.ordinal) {
      first = { ordinal: entry.holderOrdinal, entry };
    }
  }
  return first === undefined ? undefined : await creatorFromRecord(first.entry);
}

/** `entry`'s session as a principal creator, its `principal_*` taken from its RECORD (the entry's only when unreadable). */
async function creatorFromRecord(entry: SessionIndexEntry): Promise<PrincipalCreator> {
  const fromRecord = await readIndexEntryFromDisk(sessionBaseDir(), entry.file);
  const principal = fromRecord ? fromRecord.principal : entry.principal;
  return { acpxRecordId: entry.acpxRecordId, principal: principal ?? {} };
}

/**
 * Who may answer for a create INTO a seat (brick 509d3884 O1, X-1). C8.2 rule order: rule 2
 * (`spawned_by_session_id`, written by `--no-parent` when there is a caller) outranks rule 3 (a seat
 * successor answers its seat's first holder). So rule 3 answers only for a create with no `--from` and no
 * recorded spawned-by session; otherwise `undefined`, and the caller / `--from` session stays the creator.
 * Create shapes: fresh no `--seat` -> rule 4 (parent) or 5 (none); `--no-parent` with a caller -> rule 2;
 * `--seat`, no `--no-parent` or no caller -> rule 3; `--from` -> the predecessor's answer (unchanged).
 */
async function seatJoinFor(
  joining: string | undefined,
  from: SessionRecord | undefined,
  spawnedBySessionId: string | undefined,
): Promise<{ firstHolder: PrincipalCreator | undefined } | undefined> {
  if (joining === undefined || from !== undefined || spawnedBySessionId !== undefined) {
    return undefined;
  }
  return { firstHolder: await firstHolderOfSeat(joining) };
}

async function resolveAndValidateParentSessionId(
  flags: ParentFlagSource,
  options: { allowEnvFallback?: boolean } = {},
): Promise<ResolvedParentSession | undefined> {
  const ref = await resolveParentSessionRefFromFlagOrEnv(flags, options);
  if (!ref) {
    return undefined;
  }
  try {
    // Local parent: snapshot its inheritable fields, and carry the explicit url
    // when one was supplied (else downstream derives it from the id same-box).
    const fields = await parentInheritableFields(await resolveSessionRecord(ref.id));
    return { ...fields, seatId: ref.seatId ?? fields.seatId, sessionUrl: ref.url };
  } catch (error) {
    if (error instanceof SessionNotFoundError) {
      // FW-19: a parent identified by URL may live on ANOTHER box — its id won't
      // resolve locally. The url carries the host, so accept it as the parent
      // identity (linkage only; no local field inheritance). A bare --parent-id /
      // env id with no url cannot identify a cross-box session → still an error.
      if (ref.url) {
        return { acpxRecordId: ref.id, sessionUrl: ref.url };
      }
      const what = ref.seatId
        ? `seat ${ref.seatId}'s active holder, an unknown session`
        : "unknown session";
      throw new InvalidArgumentError(`${ref.label} refers to ${what}: ${ref.id}`);
    }
    throw error;
  }
}

type EffectiveSpawnAgent = {
  agentName: string;
  agentCommand: string;
  cwd: string;
  sameAgentAsParent: boolean;
  /** An explicit `--cwd` the session root overrode (§5.3) — reported as `requestedCwd`. */
  requestedCwd?: string;
};

// `sessions new`'s lineage and inheritance sources. The parent is the flags / env as always,
// except that `--from <old>` (brick 06b01b6b) supplies the old session's own parent when the
// command line names none — a derived parent that no longer resolves is dropped with a note
// rather than failing a create the operator never asked it of. `inherit` is where inherited
// model/effort/profile/output-style/brick come from: the old session under `--from`, else the parent.
async function resolveNewSessionLineage(flags: SessionsNewFlags): Promise<{
  from: SessionRecord | undefined;
  parent: ResolvedParentSession | undefined;
  inherit: ResolvedParentSession | undefined;
  spawnedBySessionId: string | undefined;
}> {
  const from = flags.from === undefined ? undefined : await resolveFromSessionRecord(flags.from);
  const caller = await resolveParentForNew(flags, from);
  // `--no-parent` (brick b40a9a5d, HoD ruling R1) drops ONLY the recorded edge — the parent
  // session and the parent SEAT. What the session inherits (agent type, model, effort,
  // credentials, brick) still resolves from the caller exactly as without the flag: a bare
  // `sessions new --no-parent` from a claude session is a claude child at the caller's model.
  // The dropped parent is kept as provenance (brick 5eaf316c) — `spawnedBySessionId`, which no
  // hierarchy view draws an edge from.
  const parent = flags.parent === false ? undefined : caller;
  return {
    from,
    parent,
    inherit: from ? await parentInheritableFields(from) : caller,
    spawnedBySessionId: flags.parent === false ? caller?.acpxRecordId : undefined,
  };
}

// Brick 28964dd8 — a successor (`--from` into the old session's own seat) is never the old
// session's child: with no parent flag its parent is the old session's own parent, or NONE for
// a top-level holder. The ACPX_SESSION_URL fallback is the CALLER — under the handover, the
// predecessor itself — so it is closed here, or a top-level successor loses its user-facing facet.
//
// ⚠️ CLOSED FOR EVERY `--from`, NOT ONLY A SUCCESSION (brick b40a9a5d, HoD ruling R4). Gating it
// on `isSuccession` left it open for an old session that holds NO seat (a legacy record): that
// `--from` mints a fresh seat, so it is not a succession, and a PARENTLESS old session then
// produced the caller's child — measured, rc 0, the caller recorded as parent and parent seat.
// `--from` says the old session's parent is the default; "none" is a value, not a gap to fill.
async function resolveParentForNew(
  flags: SessionsNewFlags,
  from: SessionRecord | undefined,
): Promise<ResolvedParentSession | undefined> {
  const flagsOnly = { allowEnvFallback: from === undefined };
  const derived = fromParentFlags(flags, from);
  if (!derived) {
    return await resolveAndValidateParentSessionId(flags, flagsOnly);
  }
  try {
    return await resolveAndValidateParentSessionId(derived);
  } catch (error) {
    if (!(error instanceof InvalidArgumentError)) {
      throw error;
    }
    process.stderr.write(
      `[acpx] --from: the old session's parent ${derived.parentId} no longer resolves; ` +
        `creating without it\n`,
    );
    return await resolveAndValidateParentSessionId(flags, flagsOnly);
  }
}

// The agent `sessions new` spawns. Its cwd is the session root whenever that is enforced (§5.2 E5:
// a `--from` successor never inherits the old session's cwd); otherwise, under `--from` the old
// session's cwd is the default (an explicit `--cwd` wins). When the new agent differs from the old
// one the agent-specific options are skipped and said so on stderr.
function resolveNewSessionAgent(params: {
  agent: ResolvedAgentInvocation;
  explicitAgentName: string | undefined;
  globalFlags: GlobalFlags;
  inherit: ResolvedParentSession | undefined;
  from: SessionRecord | undefined;
  fromRef: string | undefined;
  resumeSession: string | undefined;
  command: Command;
  config: ResolvedAcpxConfig;
}): EffectiveSpawnAgent {
  const resolved = resolveEffectiveSpawnAgent(
    params.agent,
    params.explicitAgentName,
    params.globalFlags,
    params.inherit,
    params.config,
  );
  // `--resume-session` continues an EXISTING conversation, which keeps its folder (HoD ruling
  // 2026-11-06, by D5): an explicit `--cwd` is honoured, silently; without one it starts at the root.
  const createCwd =
    params.resumeSession !== undefined && cwdFlagIsExplicit(params.command)
      ? { cwd: resolved.cwd }
      : resolveCreateCwdFromFlags({
          command: params.command,
          cwdFlag: resolved.cwd,
          fallback: params.from?.cwd,
          jsonStrict: params.globalFlags.jsonStrict,
        });
  const withCwd = { ...resolved, cwd: createCwd.cwd, requestedCwd: createCwd.requestedCwd };
  if (!params.from) {
    return withCwd;
  }
  const note = resolved.sameAgentAsParent
    ? undefined
    : skippedFromOptionsNote(params.from, params.fromRef ?? params.from.acpxRecordId);
  if (note) {
    process.stderr.write(note);
  }
  return withCwd;
}

// Resolve the agent a spawn (`sessions new` / `ensure`) actually uses, applying
// parent agent-type inheritance: a bare/defaulted spawn inside an acpx session
// adopts the parent's agent command (an explicit positional agent / --agent
// always wins), while a top-level shell with no resolvable parent keeps today's
// default. `sameAgentAsParent` then gates model/effort inheritance so an
// agent-namespaced value never crosses agent boundaries.
function resolveEffectiveSpawnAgent(
  agent: ResolvedAgentInvocation,
  explicitAgentName: string | undefined,
  globalFlags: GlobalFlags,
  parent: ResolvedParentSession | undefined,
  config: ResolvedAcpxConfig,
): EffectiveSpawnAgent {
  const agentWasExplicit = explicitAgentName !== undefined || !!globalFlags.agent?.trim();
  const agentCommand = withInheritedAgentCommand(
    agent.agentCommand,
    agentWasExplicit,
    parent?.agentCommand,
  );
  const inherited = agentCommand !== agent.agentCommand;
  // Keep the banner's display name consistent with the inherited command.
  const agentName = inherited
    ? (resolveAgentNameFromCommand(agentCommand, config.agents) ?? agent.agentName)
    : agent.agentName;
  const sameAgentAsParent = !!parent?.agentCommand && agentCommand === parent.agentCommand;
  return { agentName, agentCommand, cwd: agent.cwd, sameAgentAsParent };
}

function inheritedProfileSelection(
  globalFlags: GlobalFlags,
  sameAgentAsParent: boolean,
  parent: ResolvedParentSession | undefined,
): string | undefined {
  const explicitSelection = globalFlags.profile ?? globalFlags.subscription;
  const inheritedSelection = sameAgentAsParent
    ? (parent?.profile ?? parent?.subscription)
    : undefined;
  const selection = withInheritedProfile(explicitSelection, inheritedSelection);
  if (explicitSelection !== undefined) {
    return selection;
  }
  if (selectionIsLocked(selection)) {
    return undefined;
  }
  return selection;
}

// brick://5bac5564 R1: the PRIMARY Fable-leak site. A bare child of a Fable
// parent inherits `fable` here. Resolve, tag provenance, then run the invariant
// guard so an IMPLICIT Fable is rewritten to the non-Fable default while an
// explicit `--model fable` is preserved. modelSource is also load-bearing for
// the reuse-branch clobber-guard (RE-ENSURE-CLOBBER addendum).
//
// `succession` (brick 28964dd8): `parent` is the predecessor whose seat this session joins, so
// its model arrives as "succession" and the guard keeps it, Fable included.
function guardedSpawnModel(
  explicitModel: string | undefined,
  sameAgentAsParent: boolean,
  parent: ResolvedParentSession | undefined,
  succession: boolean,
): ReturnType<typeof guardImplicitFable> {
  const inheritedModel = sameAgentAsParent ? parent?.model : undefined;
  return guardImplicitFable({
    resolvedModel: withInheritedModel(explicitModel, inheritedModel),
    explicitModel,
    source: resolveSpawnModelSource(
      explicitModel,
      inheritedModel,
      succession ? { modelSource: parent?.modelSource } : undefined,
      codexDefaultSource(parent?.agentCommand, parent?.modelSource),
    ),
  });
}

// Assemble the child's sessionOptions, layering parent inheritance over the
// global flags. Credential, model, and effort inheritance all require the child
// to resolve to the SAME agent as its parent; explicit child values win
// throughout. effort for a non-claude child is harmless here — the creation sites
// only write/apply it when the session advertises `effort`.
function inheritedSpawnSessionOptions(
  globalFlags: GlobalFlags,
  sameAgentAsParent: boolean,
  parent: ResolvedParentSession | undefined,
  agentCommand: string,
  succession: boolean,
): NonNullable<Parameters<SessionModule["createSession"]>[0]["sessionOptions"]> {
  const guarded = guardedSpawnModel(globalFlags.model, sameAgentAsParent, parent, succession);
  return {
    ...sessionOptionsFromGlobalFlags(globalFlags),
    disallowedTools: resolveClaudeDefaultDisallowedTools(agentCommand, globalFlags.disallowedTools),
    model: guarded.model,
    modelSource: guarded.source,
    ...(guarded.forced ? { modelGuardBlocked: guarded.blocked } : {}),
    // `--model default` names the default as it is, so the parent lends no depth either.
    reasoningEffort: withInheritedReasoningEffort(
      globalFlags.reasoningEffort,
      sameAgentAsParent && !isCodexDefaultRequest(agentCommand, globalFlags.model)
        ? parent?.effort
        : undefined,
    ),
    // brick://874fee67: same-agent gated exactly like model/effort — a Claude
    // style must never reach a Codex child. An explicit --output-style always wins.
    outputStyle: withInheritedOutputStyle(
      globalFlags.outputStyle,
      sameAgentAsParent ? parent?.outputStyle : undefined,
    ),
    profile: inheritedProfileSelection(globalFlags, sameAgentAsParent, parent),
  };
}

function recordPrincipal(
  metadata: Record<string, string> | undefined,
  params: {
    inherit: ResolvedParentSession | undefined;
    seatJoin?: { firstHolder?: PrincipalCreator };
  },
): Record<string, string> | undefined {
  return params.seatJoin === undefined
    ? withRecordedPrincipal(metadata, params.inherit)
    : withSeatJoinPrincipal(metadata, params.seatJoin.firstHolder);
}

/**
 * The metadata a `sessions new` carries over before brick / principal: §5.8's worktree keys from a `--from`
 * source, and (brick fac2128a §4.2) on ANY join the seat-name marker only from a succession's predecessor.
 */
function newSessionCarriedMetadata(
  osMetadata: Record<string, string> | undefined,
  flags: SessionsNewFlags,
  from: SessionRecord | undefined,
): Record<string, string> | undefined {
  return withJoinSeatAutoName(
    from ? withInheritedWorktree(osMetadata, from.metadata) : osMetadata,
    seatToJoin(flags, from) !== undefined,
    isSuccession(flags, from) ? from?.metadata : undefined,
  );
}

function buildSessionStartOptions(params: {
  agent: EffectiveSpawnAgent;
  flags: SessionsNewFlags;
  globalFlags: GlobalFlags;
  config: ResolvedAcpxConfig;
  permissionMode: ReturnType<typeof resolvePermissionMode>;
  permissionPolicy?: PermissionPolicy;
  parent?: ResolvedParentSession;
  /** `--no-parent` only: the dropped parent, as write-once provenance (brick 5eaf316c). */
  spawnedBySessionId?: string;
  /** Where inherited model/effort/profile/output-style/brick come from: the spawning `parent`,
   * or — under `sessions new --from` (brick 06b01b6b) — the old session's fields. Always passed,
   * so a caller cannot forget it; `parent` stays the lineage edge either way. */
  inherit: ResolvedParentSession | undefined;
  /** `sessions new --from`: the old session (its seat, allowed tools, system prompt, policy). */
  from?: SessionRecord;
  resolvedBrick?: string | false;
  /** Brick `9984c510` — the leg `resolveBrickFlagValue` took for `resolvedBrick`,
   * when it is a string. See `SessionCreateOptions.explicitBrickFlagValidated`. */
  resolvedBrickValidated?: boolean;
  /** Present only for a create INTO an existing seat with no `--from` and no recorded spawned-by session
   * (brick 509d3884 O1, X-1): the seat's first holder, whose answer the new holder copies (C8.2 rule 3)
   * instead of the caller's or a bare shell's `none`. Absent when rule 2 (`--no-parent`) applies. */
  seatJoin?: { firstHolder: PrincipalCreator | undefined };
  /** `flags.metadata` with the OS precedence folded in (`withOsChoice`). */
  osMetadata: Record<string, string> | undefined;
}): Parameters<SessionModule["createSession"]>[0] {
  return {
    agentCommand: params.agent.agentCommand,
    recordId: params.flags.recordId,
    agentName: params.agent.agentName,
    cwd: params.agent.cwd,
    seatName: params.flags.name,
    resumeSessionId: params.flags.resumeSession,
    ...(params.flags.sleeping === true ? { sleeping: true } : {}),
    parentSessionId: params.parent?.acpxRecordId,
    parentSessionUrl: params.parent?.sessionUrl,
    parentSeatId: params.parent?.seatId,
    spawnedBySessionId: params.spawnedBySessionId,
    // D11 — the join, and it comes ONLY from an explicit flag: `--seat`, or `--from <old>`,
    // which NAMES the predecessor whose seat this session is the prepared successor of
    // (brick 06b01b6b — the handover's create step). 🛑 Never from
    // `params.parent?.seatId` beside it, nor from `ACPX_SEAT_URL`, a brick, a cwd or a
    // template: joining a seat by INFERENCE is the mis-seating this design refuses,
    // and a wrong seat is a wrong identity that every later block inherits with no
    // signature to detect it. The two fields on these adjacent lines are easy to
    // conflate and mean opposite things — `parentSeatId` records WHO SPAWNED ME,
    // `seatId` records WHICH SEAT I HOLD. An explicit `--seat` beats `--from`'s seat.
    seatId: seatToJoin(params.flags, params.from),
    seatFavorite: params.flags.favorite === true,
    // F2 (brick 3dff714d) / DECISIONS.md AMENDMENT — computed exactly as
    // before for BOTH fresh-mint and join: `withInheritedBrick` still mixes in
    // the spawner's ambient `parent?.brick` here. That is deliberate, not the
    // bug: on a join into a BRICK-LESS seat (the dominant legacy population,
    // per F1) absence means UNKNOWN, not "none", and the ambient fallback is
    // "today's behaviour, preserved" (truth-table row 7). On a join into a
    // seat that DOES carry a brick, this computed value is OVERRIDDEN in
    // `createSessionRecordWithClient` (`resolveJoinedSeatBrickMetadata`),
    // which has the seat row in hand — this function has no I/O and cannot
    // read it, so it cannot make that distinction itself.
    // brick b0968426 (C8.3): the principal is the CREATOR's — the spawning caller, or the old session under
    // `--from` (a handover successor answers its seat's principal) — resolved as `params.inherit`. Into an
    // existing seat with no `--from` the creator is the seat's first holder (C8.2 rule 3; brick 509d3884 O1).
    // P3a §2 — `params.osMetadata` is the metadata with the creation precedence already folded in
    // (`withOsChoice`, computed by the caller BEFORE anything is created, so a `--os` refusal creates nothing).
    metadata: recordPrincipal(
      withInheritedBrick(
        applyBrickFlag(
          // §5.8 carry rule: a `--from` / handover successor continues in the old session's worktree.
          // brick fac2128a §4.2: on ANY join the seat-name marker comes only from a succession's predecessor.
          newSessionCarriedMetadata(params.osMetadata, params.flags, params.from),
          params.resolvedBrick,
        ),
        params.inherit?.brick,
        params.resolvedBrick === false,
      ),
      params,
    ),
    // The RAW flag, never mixed with inheritance — `resolveJoinedSeatBrickMetadata`
    // needs to tell "the operator explicitly said X" apart from "nothing was
    // said and this is ambient", which the mixed `metadata.brick` above cannot
    // do once inheritance has been applied. `string` = explicit `--brick`,
    // `false` = explicit `--no-brick`, `undefined` = neither flag given.
    explicitBrickFlag: params.resolvedBrick,
    explicitBrickFlagValidated: params.resolvedBrickValidated,
    mcpServers: params.config.mcpServers,
    permissionMode: params.permissionMode,
    nonInteractivePermissions: params.globalFlags.nonInteractivePermissions,
    permissionPolicy: params.permissionPolicy,
    authCredentials: params.config.auth,
    authPolicy: params.globalFlags.authPolicy,
    terminal: params.globalFlags.terminal,
    timeoutMs: params.globalFlags.timeout,
    verbose: params.globalFlags.verbose,
    sessionOptions: withFromOptions(
      inheritedSpawnSessionOptions(
        params.globalFlags,
        params.agent.sameAgentAsParent,
        params.inherit,
        params.agent.agentCommand,
        isSuccession(params.flags, params.from),
      ),
      params.from,
      params.agent.sameAgentAsParent,
    ),
  };
}

type ResolvedBrickFlagValue = {
  readonly value: string | false | undefined;
  readonly validated: boolean;
};

/**
 * Brick `9984c510` — now returns the LEG alongside the ref, so callers can
 * mark a freshly minted seat's `brick_id` VALIDATED vs UNVALIDATED without
 * re-deriving it. `validated` is `false` whenever no explicit `--brick` was
 * resolved THIS call (no flag, or `--no-brick`) — there is nothing to have
 * validated.
 */
async function resolveBrickFlagValue(
  brick: string | false | undefined,
): Promise<ResolvedBrickFlagValue> {
  if (brick === false) {
    return { value: false, validated: false };
  }
  if (typeof brick === "string") {
    const resolved = await resolveBrickFlagRef(brick);
    return { value: resolved.ref, validated: resolved.validated };
  }
  return { value: undefined, validated: false };
}

// A copy's cwd: the session root whenever that is enforced (§5.2 E5 — a copy, fork, by-the-way or
// template spawn never inherits the source cwd); otherwise the source's cwd unless `--cwd` names one.
function resolveCopyDestinationCwd(
  command: Command,
  globalFlags: GlobalFlags,
  source: SessionRecord,
): CreateCwdResolution {
  return resolveCreateCwdFromFlags({
    command,
    cwdFlag: globalFlags.cwd,
    fallback: source.cwd,
    jsonStrict: globalFlags.jsonStrict,
  });
}

async function sourceDefaultForkName(source: SessionRecord): Promise<string> {
  const sourceName = (await seatDisplayName(source)) ?? source.title ?? "session";
  return `${sourceName} (fork)`;
}

/**
 * Brick fac2128a §4.2 — the copy's `seat_auto_name` when acpx made the name up (no `-s`). It REPLACES any
 * caller-passed value: the stored name is acpx's default, so a different caller value could only mark a
 * name the seat does not carry. With `-s` the metadata is returned untouched (a passed marker is then
 * checked against the stored name at the create, `withVerifiedSeatAutoName`).
 *
 * 🛑 An EPHEMERAL copy (`--ephemeral`, a by-the-way side thread) carries NO marker at all — neither acpx's
 * default nor a caller's: side threads are not naming targets (CONCEPTION §5 row 9), and their agent must
 * not rename the seat it was forked into.
 */
function withAcpxDefaultSeatName(
  metadata: Record<string, string> | undefined,
  acpxDefaultName: string | undefined,
  ephemeral: boolean,
): Record<string, string> | undefined {
  if (ephemeral) {
    return withoutSeatAutoName(metadata);
  }
  return acpxDefaultName === undefined
    ? metadata
    : { ...metadata, [SEAT_AUTO_NAME_KEY]: acpxDefaultName };
}

function agentTypeLabel(agentCommand: string, config: ResolvedAcpxConfig): string {
  return resolveAgentNameFromCommand(agentCommand, config.agents) ?? agentCommand;
}

function copyMetadata(
  flags: SessionsCopyFlags,
  source: SessionRecord,
  forkAtMessageIndex: number,
  forkAtLogIndex: number | undefined,
  requireTemplate: boolean,
): Record<string, string> | undefined {
  // §5.8 carry rule: a copy/fork/by-the-way continues the source's work, in the source's worktree;
  // a `--from-template` child starts new work and never inherits it.
  const metadata: Record<string, string> = {
    ...(requireTemplate ? flags.metadata : withInheritedWorktree(flags.metadata, source.metadata)),
  };
  if (flags.ephemeral === true) {
    metadata.byway = "1";
    metadata.byway_parent = source.acpxRecordId;
    metadata.byway_at = String(forkAtMessageIndex);
  }
  if (forkAtLogIndex !== undefined) {
    // Metadata, not a record field: the absolute position where the copy ends
    // in the SOURCE's history (`entry[fork_at_log_index - 1]` is its last
    // inherited entry). A new persisted field would have to survive every
    // allowlist that rebuilds the record.
    metadata.fork_at_log_index = String(forkAtLogIndex);
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function sourceSessionOptions(source: SessionRecord) {
  const sessionOptions = { ...sessionOptionsFromRecord(source) };
  const reasoningEffort = getDesiredConfigOptions(source.acpx).effort;
  if (reasoningEffort !== undefined) {
    sessionOptions.reasoningEffort = reasoningEffort;
  }
  // brick://874fee67: sessionOptionsFromRecord already carries the DURABLE
  // session_options.output_style. Overlay the live desired layer the same way
  // effort does, so a style set on the source after its last persist still
  // reaches the copy.
  const outputStyle = getDesiredConfigOptions(source.acpx).outputStyle;
  if (outputStyle !== undefined) {
    sessionOptions.outputStyle = outputStyle;
  }
  return Object.keys(sessionOptions).length > 0 ? sessionOptions : undefined;
}

function sourceDesiredConfigOptions(source: SessionRecord): Record<string, string> | undefined {
  const desired = getDesiredConfigOptions(source.acpx);
  return Object.keys(desired).length > 0 ? desired : undefined;
}

function applyCopyCredentialOverride(
  merged: NonNullable<ReturnType<typeof sourceSessionOptions>>,
  globalFlags: GlobalFlags,
  inheritedCredential: string | undefined,
): void {
  const explicitCredential = globalFlags.profile ?? globalFlags.subscription;
  if (explicitCredential !== undefined) {
    merged.profile = explicitCredential;
    delete merged.subscription;
    return;
  }
  if (selectionIsLocked(inheritedCredential)) {
    throw new SubscriptionLockedError(inheritedCredential as string);
  }
}

function applyCopyModelOverrides(
  merged: NonNullable<ReturnType<typeof sourceSessionOptions>>,
  model: string | undefined,
  reasoningEffort: string | undefined,
  outputStyle: string | undefined,
): void {
  if (model !== undefined) {
    merged.model = model;
  }
  if (reasoningEffort !== undefined) {
    merged.reasoningEffort = reasoningEffort;
  }
  if (outputStyle !== undefined) {
    merged.outputStyle = outputStyle;
  }
}

// #3 — template params as defaults, explicit flag overrides. Precedence:
// explicit `--model`/`--reasoning-effort` > template/source value > box default.
// Layers the explicit global flag over the source's baked-in value via the same
// pure helpers plain-`new` uses for parent inheritance ("child" = explicit copy
// flag, "inherit" = template value). Same-agent is guaranteed on the copy path
// (assertCopyAgentLock), so no cross-agent gating is needed. When neither the
// flag nor the source sets a field it is omitted → falls to the box default, and
// with no explicit flag the result is byte-identical to `sourceSessionOptions`.
// brick://5bac5564 R2, narrowed by brick 15252af6 (Daniel, 2026-11-20): a TEMPLATE copy is
// a new piece of work, so its inherited model is guarded like a spawn — an implicit Fable is
// forced to the non-Fable default, an explicit `--model fable` is preserved. A fork / copy /
// by-the-way of an ORDINARY session is the same conversation and KEEPS the source's model and
// its `model_source` verbatim, Fable included: forcing it off Fable loses Anthropic's prompt
// cache and costs more, not less.
//
// ⚠️ DO NOT "SIMPLIFY" THE ORDINARY-SOURCE BRANCH INTO `resolveSpawnModelSource(undefined, base)`.
// That yields "inherited", and the serve-time belt (`guardServedModel`) forces an "inherited"
// Fable at the first turn — the copy would be downgraded anyway, one step later. Tests:
// `test/sessions-copy-fable.test.ts`.
function applyGuardedCopyModel(
  merged: NonNullable<ReturnType<typeof sourceSessionOptions>>,
  globalFlags: GlobalFlags,
  baseModel: string | undefined,
  templateCopy: boolean,
  sourceDefault: "default" | undefined,
): void {
  const explicitModel = globalFlags.model;
  if (!templateCopy && !explicitModel?.trim()) {
    // `merged` already holds the source's own `model` and `model_source`.
    applyCopyModelOverrides(
      merged,
      undefined,
      withInheritedReasoningEffort(globalFlags.reasoningEffort, merged.reasoningEffort),
      withInheritedOutputStyle(globalFlags.outputStyle, merged.outputStyle),
    );
    return;
  }
  const guarded = guardImplicitFable({
    resolvedModel: withInheritedModel(explicitModel, baseModel),
    explicitModel,
    source: resolveSpawnModelSource(explicitModel, baseModel, undefined, sourceDefault),
  });
  applyCopyModelOverrides(
    merged,
    guarded.model,
    withInheritedReasoningEffort(globalFlags.reasoningEffort, merged.reasoningEffort),
    // brick://874fee67: an explicit --output-style must beat the template/source
    // style on the copy path too, exactly as --reasoning-effort does. Without
    // this the flag is silently swallowed by `sessions copy` / fork.
    withInheritedOutputStyle(globalFlags.outputStyle, merged.outputStyle),
  );
  if (guarded.model !== undefined) {
    merged.modelSource = guarded.source;
    if (guarded.forced) {
      merged.modelGuardBlocked = guarded.blocked;
    }
  }
}

function copySessionOptionsWithOverride(
  source: SessionRecord,
  globalFlags: GlobalFlags,
  copy: { flags: SessionsCopyFlags; requireTemplate: boolean },
): ReturnType<typeof sourceSessionOptions> {
  const base = withoutTemplateCredential(source, sourceSessionOptions(source));
  const merged = { ...base };
  applyCopyCredentialOverride(merged, globalFlags, base?.profile ?? base?.subscription);
  // brick 15252af6: the Fable guard binds a template copy only. A record that carries a
  // `template` block at all counts, as it does for `withoutTemplateCredential`.
  const templateCopy =
    isTemplateCopy(copy.flags, source, copy.requireTemplate) || source.template !== undefined;
  applyGuardedCopyModel(
    merged,
    globalFlags,
    base?.model,
    templateCopy,
    codexDefaultSource(source.agentCommand, base?.modelSource),
  );
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * brick 765510a3 (Daniel, 2026-11-16: "It doesn't make sense for the template to be bound to any
 * subscription"): a copy of a TEMPLATE takes its model and effort from it, never its
 * subscription. The copy gets its subscription by normal selection (an explicit
 * `--profile`/`--subscription`, otherwise the registry default and failover), like any new session.
 * The template's own subscription is only where its one turn happened to run. Inheriting it pinned
 * every start to that account, so an exhausted account failed all of them, and a lock on it refused
 * them. A copy of an ordinary session still inherits, as before.
 *
 * ⚠️ DO NOT DROP THE TEMPLATE GATE TO "SIMPLIFY". A fork of a working session keeps its account on
 * purpose. `test/fork-cross-subscription.test.ts` → "765510a3 template binding" pins both sides.
 */
function withoutTemplateCredential(
  source: SessionRecord,
  options: ReturnType<typeof sourceSessionOptions>,
): ReturnType<typeof sourceSessionOptions> {
  if (source.template === undefined || options === undefined) {
    return options;
  }
  const { profile: _profile, subscription: _subscription, ...rest } = options;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

// Mirror of the above for `desiredConfigOptions` — the persisted desired effort
// that the downstream apply path reads. Explicit `--reasoning-effort` wins over
// the template's baked-in effort; byte-identical to `sourceDesiredConfigOptions`
// when no flag is passed.
function copyDesiredConfigOptionsWithOverride(
  source: SessionRecord,
  globalFlags: GlobalFlags,
): Record<string, string> | undefined {
  const base = sourceDesiredConfigOptions(source);
  const effort = withInheritedReasoningEffort(globalFlags.reasoningEffort, base?.effort);
  // brick://874fee67: mirror of the effort override — explicit --output-style
  // wins over the template's baked-in style; byte-identical to the source when
  // no flag is passed.
  const outputStyle = withInheritedOutputStyle(globalFlags.outputStyle, base?.outputStyle);
  const merged = { ...base };
  if (effort !== undefined) {
    merged.effort = effort;
  }
  if (outputStyle !== undefined) {
    merged.outputStyle = outputStyle;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export const NOTHING_TO_COPY_YET_MESSAGE = "nothing to copy yet — it has never run";

function assertCopyableSource(source: SessionRecord): void {
  if (source.kind === "subagent") {
    throw new Error("Cannot copy a subagent session");
  }
  // UMQ K7 (CONCEPTION §6.3): a sleeping session has no conversation and no ACP session to fork.
  if (source.acpx?.sleeping || source.acpSessionId === "") {
    throw new Error(`Cannot copy session ${source.acpxRecordId}: ${NOTHING_TO_COPY_YET_MESSAGE}`);
  }
}

/**
 * The EFFECTIVE fork index for the CLI's own use (the `byway_at` metadata).
 *
 * The same two rules `resolveForkSourceContext` applies, called here as well so
 * a refusal happens BEFORE an adapter process is spawned — `resolveForkSourceContext`
 * is the authoritative choke point (acpx-ui reaches it too) but runs after
 * `client.start()`. Both call the ONE pair of descriptor functions; neither
 * re-derives the rule.
 */
/** brick 0dc53ac9: one stderr line when the copy's agent context ends before its record cut. */
function warnIfContextEndsEarly(created: SessionRecord, forkAtLogIndex: number | undefined): void {
  const end = created.metadata?.fork_context_end_log_index;
  if (forkAtLogIndex !== undefined && typeof end === "string") {
    process.stderr.write(
      `[acpx] warning: the copy's agent context ends at log index ${end}, before the record cut at ${forkAtLogIndex} (metadata fork_context_end_log_index=${end})\n`,
    );
  }
}

function assertCopyCutFlags(flags: SessionsCopyFlags): void {
  if (flags.atIndex !== undefined && flags.atLogIndex !== undefined) {
    throw new InvalidArgumentError("--at-index and --at-log-index are mutually exclusive");
  }
  if (flags.expectEntry !== undefined && flags.atLogIndex === undefined) {
    throw new InvalidArgumentError("--expect-entry requires --at-log-index");
  }
}

/**
 * The fork index (`byway_at`, the inherited count) and, for `--at-log-index`, the
 * absolute position. The `--at-log-index` resolution runs here as well as in
 * `resolveForkSourceContext` for the same reason the `--at-index` rules do: so a
 * refusal — out of range, or FORK_CUT_MOVED — happens before an adapter spawns.
 *
 * ⚠️ `byway_at` MUST equal the record's `forked_at_message_index`, which counts the
 * source's FULL history before the cut (brick bd806cad) — never `source.messages` or
 * the adapter's ≤200-entry window. acpx-ui slices a byway's tangent by `byway_at`;
 * TE F-2 found it at 200 on a record saying 274. Test: every `copy` in
 * `sessions-copy-at-log-index.test.ts` asserts the two are equal.
 */
async function resolveCopyCut(
  source: SessionRecord,
  flags: SessionsCopyFlags,
): Promise<{ forkAtMessageIndex: number; forkAtLogIndex?: number }> {
  assertCopyCutFlags(flags);
  if (flags.atLogIndex === undefined && flags.atIndex === undefined) {
    // Copy-all: the record inherits the whole history, not the hydrated window.
    const { readFullSourceHistory } = await import("./session/fork-at-log-index.js");
    return { forkAtMessageIndex: (await readFullSourceHistory(source)).messages.length };
  }
  if (flags.atLogIndex === undefined) {
    return {
      forkAtMessageIndex: resolveForkAtMessageIndex(source, flags.atIndex, source.agentCommand),
    };
  }
  const { resolveLogIndexForkWindow } = await import("./session/fork-at-log-index.js");
  const window = await resolveLogIndexForkWindow({
    source,
    agentCommand: source.agentCommand,
    atLogIndex: flags.atLogIndex,
    expectEntry: flags.expectEntry,
  });
  return { forkAtMessageIndex: window.history.before.length, forkAtLogIndex: window.logIndex };
}

function resolveForkAtMessageIndex(
  source: SessionRecord,
  atIndex: number | undefined,
  agentCommand: string,
): number {
  const messageCount = source.messages.length;
  assertForkAtIndexHonoured(agentCommand, atIndex);
  const requested = atIndex ?? messageCount;
  if (requested < 0 || requested > messageCount) {
    throw new InvalidArgumentError(`--at-index out of range (0-${messageCount})`);
  }
  return atIndex === undefined ? requested : resolveEffectiveForkIndex(agentCommand, requested);
}

function assertCopyAgentLock(params: {
  explicitAgentName?: string;
  globalFlags: GlobalFlags;
  pathAgent: ResolvedAgentInvocation;
  source: SessionRecord;
  config: ResolvedAcpxConfig;
}): void {
  const agentWasExplicit =
    params.explicitAgentName !== undefined || !!params.globalFlags.agent?.trim();
  if (!agentWasExplicit || params.pathAgent.agentCommand === params.source.agentCommand) {
    return;
  }
  // Same ADAPTER TYPE under a different command spelling is NOT a cross-agent
  // copy — the copy uses `source.agentCommand` verbatim regardless of the path
  // agent, so the only thing to guard is a genuine agent-TYPE change. The
  // exact-string check above is too strict: a registry default and a config
  // `agents` override can spell the same adapter two ways — so a session created
  // under one spelling could not be forked/copied/byway-ed once the resolver
  // yielded another (acpx-ui surfaced this as a 502 on byway-create;
  // brick://4dd3ee2c). Allow when both commands classify to the same
  // adapter kind; fall through to the strict reject only for a raw/unknown
  // command on either side (escape-hatch `--agent`).
  const sourceKind = acpAdapterKind(params.source.agentCommand);
  const pathKind = acpAdapterKind(params.pathAgent.agentCommand);
  if (sourceKind !== undefined && sourceKind === pathKind) {
    return;
  }
  const sourceType = agentTypeLabel(params.source.agentCommand, params.config);
  throw new Error(
    `sessions copy preserves the source agent type (${sourceType}); cannot copy as ${params.pathAgent.agentName}`,
  );
}

function resolveSessionListFilterCwd(
  flags: Pick<SessionsListFlags, "filterCwd">,
  agentCwd: string,
): string | undefined {
  return flags.filterCwd ? path.resolve(agentCwd, flags.filterCwd) : undefined;
}

async function printLocalSessionsList(
  agentCommand: string,
  agentName: string,
  filterCwd: string | undefined,
  format: OutputFormat,
  includeByways: boolean,
  jsonStrict: boolean,
): Promise<void> {
  const [{ listSessionsForAgent, listUnlistedRecordFiles }, { printSessionsByFormat }] =
    await Promise.all([loadSessionModule(), loadOutputRenderModule()]);
  // Brick 6867bbfc §5.9 — a byway is a human's side conversation, not one of the caller's
  // sessions; listed only on request. The adapter-path fallback below inherits this.
  // brick 929670fc (REG-2) — every record that leaves this listing unloadable is NAMED below, whether it never got an index
  // entry (listUnlistedRecordFiles) or already had one and went bad since (the onUnloadable drop point).
  const unlisted = new Map<string, string>();
  const sessions = (
    await listSessionsForAgent(agentCommand, agentName, ({ file, reason }) =>
      unlisted.set(file, reason),
    )
  ).filter((session) => includeByways || !isBywaySessionRecord(session));
  const filtered = filterCwd ? sessions.filter((session) => session.cwd === filterCwd) : sessions;
  printSessionsByFormat(filtered, format, await seatColumnLabeller());
  // A record the reader cannot load is not listed; it is NAMED here (once per list run), never silently dropped. The
  // listing's stdout stays exactly what it was (a bare array in json); `--json-strict` keeps stderr machine-clean, as for
  // the index-rebuild notice.
  if (!(jsonStrict && format === "json")) {
    for (const { file, reason } of await listUnlistedRecordFiles()) {
      unlisted.set(file, reason);
    }
    for (const [file, reason] of unlisted) {
      process.stderr.write(`[acpx] WARNING: session record ${file} is not listed: ${reason}\n`);
    }
  }
}

/**
 * The `sessions list --local` seat column (hole #7): `seat <seat8> <name>`. Display-only and
 * best-effort — an unreadable store or a malformed row degrades the NAME to `(unnamed)`,
 * never the listing; a record with no seat reads `seat -`.
 */
async function seatColumnLabeller(): Promise<(session: Pick<SessionRecord, "seatId">) => string> {
  const store = await readSeatStore(sessionBaseDir()).catch(() => undefined);
  return (session) => {
    if (!session.seatId) {
      return "seat -";
    }
    let name: string | undefined;
    try {
      name = store ? seatNameFromStore(store, session.seatId) : undefined;
    } catch {
      // display-only: a malformed row or unhealthy store never fails the list
    }
    return `seat ${session.seatId.slice(0, 8)} ${name ?? "(unnamed)"}`;
  };
}

// Shared prompt-delivery core: build the output formatter and enqueue/run the
// prompt against an existing session. Used by `handlePrompt` and by the
// `sessions new --from-template` auto-fire (which calls it with
// waitForCompletion:false so the spawn returns promptly while the warm child
// works the prompt asynchronously).
async function deliverPrompt(params: {
  sessionId: string;
  prompt: import("../types.js").PromptInput;
  waitForCompletion: boolean;
  globalFlags: GlobalFlags;
  permissionMode: ReturnType<typeof resolvePermissionMode>;
  permissionPolicy?: PermissionPolicy;
  outputPolicy: ReturnType<typeof resolveRequestedOutputPolicy>;
  config: ResolvedAcpxConfig;
  messageId?: string;
  onSubmitAccepted?: () => void;
  batch?: BatchFileMember[];
}) {
  const { createOutputFormatter } = await loadOutputModule();
  const { sendSession } = await loadSessionModule();
  const outputFormatter = createOutputFormatter(params.outputPolicy.format, {
    jsonContext: {
      sessionId: params.sessionId,
    },
    suppressReads: params.outputPolicy.suppressReads,
  });
  return sendSession({
    sessionId: params.sessionId,
    prompt: params.prompt,
    mcpServers: params.config.mcpServers,
    permissionMode: params.permissionMode,
    permissionModeExplicit: hasExplicitPermissionModeFlag(params.globalFlags),
    nonInteractivePermissions: params.globalFlags.nonInteractivePermissions,
    permissionPolicy: params.permissionPolicy,
    authCredentials: params.config.auth,
    authPolicy: params.globalFlags.authPolicy,
    terminal: params.globalFlags.terminal,
    outputFormatter,
    errorEmissionPolicy: {
      queueErrorAlreadyEmitted: params.outputPolicy.queueErrorAlreadyEmitted,
    },
    suppressSdkConsoleErrors: params.outputPolicy.suppressSdkConsoleErrors,
    timeoutMs: params.globalFlags.timeout,
    ttlMs: params.globalFlags.ttl,
    maxQueueDepth: params.config.queueMaxDepth,
    promptRetries: params.globalFlags.promptRetries,
    codexSubscriptionCapWeeklyPercent: params.config.codexSubscriptionCapWeeklyPercent,
    verbose: params.globalFlags.verbose,
    waitForCompletion: params.waitForCompletion,
    messageId: params.messageId,
    onSubmitAccepted: params.onSubmitAccepted,
    ...(params.batch ? { batch: params.batch } : {}),
    sessionOptions: sessionOptionsFromGlobalFlags(params.globalFlags),
  });
}

/**
 * UMQ D1 — the routing half of {@link sendPromptToRecipient}: `not-routed` = take the direct path
 * as always. Cheap conditions first; the owner-tree census last (R12).
 */
async function maybeRouteAgentPrompt(
  context: SendPromptContext,
): Promise<RoutedPromptOutcome | { kind: "not-routed" }> {
  const { record, flags, globalFlags } = context;
  const route = decideAgentPromptRoute({
    caller: resolveLedgerCaller(),
    messageId: flags.messageId,
    batchFile: flags.batchFile !== undefined,
  });
  // Call-home mode (an agent pod's prompt for another session): always routed — no owner of this
  // recipient runs in THIS pod, so "its agent is running" is no reason to stream directly.
  if (!route || (!route.callHome && (await recipientRunsDirectly(record, flags)))) {
    return { kind: "not-routed" };
  }
  return await runRoutedPrompt({
    route,
    record,
    addressedSeat: context.addressedSeat,
    prompt: context.prompt,
    taskOptions: routedTaskOptions(context.command, globalFlags, context.permissionMode),
    jsonStrict: globalFlags.jsonStrict === true,
    ownerInputs: {
      sessionId: record.acpxRecordId,
      permissionMode: context.permissionMode,
      permissionModeExplicit: hasExplicitPermissionModeFlag(globalFlags),
      nonInteractivePermissions: globalFlags.nonInteractivePermissions,
      authPolicy: globalFlags.authPolicy,
      terminal: globalFlags.terminal,
    },
  });
}

/**
 * Wait mode (CONCEPTION §7.2): a recipient whose agent is running or starting takes today's direct
 * path — no room question, and the reply streams as today. Anything else is routed, and not waited for.
 */
async function recipientRunsDirectly(record: SessionRecord, flags: PromptFlags): Promise<boolean> {
  if (flags.wait === false) {
    return false;
  }
  const [{ readQueueOwnerLiveness }, { isOwnerPossiblyAlive }] = await Promise.all([
    import("./queue/lease-store.js"),
    import("./session/session-control.js"),
  ]);
  return isOwnerPossiblyAlive(await readQueueOwnerLiveness(record.acpxRecordId));
}

/**
 * What THIS command line asks of its turn — the per-task fields of `submit_prompt`, EXPLICIT ones
 * only (`MemberTaskOptions`, CONTRACTS §6.3). Defaults ride no member: members with different
 * options are different turns, so a default stamped on every routed prompt would split a batch that
 * a person's or atrium's option-less message belongs to.
 *
 * ⚠️ `approve-all` is NOT carried: atrium's batch call runs `--approve-all` already (CONTRACTS §1.1),
 * and agents pass it on nearly every line, so carrying it would make the common member "different".
 */
function routedTaskOptions(
  command: Command,
  globalFlags: GlobalFlags,
  permissionMode: ReturnType<typeof resolvePermissionMode>,
): MemberTaskOptions | undefined {
  const opts = command.optsWithGlobals<Record<string, unknown>>();
  const sessionOptions = Object.fromEntries(
    Object.entries(sessionOptionsFromGlobalFlags(globalFlags)).filter(
      ([, value]) => value !== undefined,
    ),
  );
  const explicit: Record<string, unknown> = {
    permissionMode:
      hasExplicitPermissionModeFlag(globalFlags) && permissionMode !== "approve-all"
        ? permissionMode
        : undefined,
    nonInteractivePermissions:
      typeof opts.nonInteractivePermissions === "string"
        ? globalFlags.nonInteractivePermissions
        : undefined,
    permissionPolicy: globalFlags.permissionPolicy,
    timeoutMs: typeof opts.timeout === "number" ? globalFlags.timeout : undefined,
    promptRetries: globalFlags.promptRetries,
    sessionOptions: Object.keys(sessionOptions).length > 0 ? sessionOptions : undefined,
  };
  const parsed = parseMemberTaskOptions(explicit);
  if (parsed === null) {
    throw new InvalidArgumentError(
      "the options on this prompt line cannot be carried to atrium's queue",
    );
  }
  return withoutEmptyOptions(parsed);
}

/**
 * `parseMemberTaskOptions` keeps only the session options the queue protocol carries, so a command
 * line whose only session option is one it does not (`--subscription`, `--output-style`, …) parses
 * to an EMPTY `sessionOptions`. An empty object is still "different options" to the owner's
 * `nextBatch`: drop it, and the whole value when nothing is left. (Found by the real-agent self-test:
 * the first POST carried `task_options: {"sessionOptions": {}}`.)
 */
function withoutEmptyOptions(
  options: MemberTaskOptions | undefined,
): MemberTaskOptions | undefined {
  if (options === undefined) {
    return undefined;
  }
  const { sessionOptions, ...rest } = options;
  const kept: MemberTaskOptions = {
    ...rest,
    ...(sessionOptions !== undefined && Object.keys(sessionOptions).length > 0
      ? { sessionOptions }
      : {}),
  };
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** The recipient as a sender names it: the seat's name, else the seat or session id's first 8. */
async function routedTargetLabel(
  record: SessionRecord,
  addressedSeat: string | undefined,
): Promise<string> {
  return (
    (await seatDisplayName(record)) ??
    (addressedSeat ?? record.seatId ?? record.acpxRecordId).slice(0, 8)
  );
}

async function printRoutedSend(
  context: SendPromptContext,
  answer: MessageRouteAnswer,
): Promise<void> {
  const { record, addressedSeat, flags, outputPolicy } = context;
  const { printRoutedPromptByFormat } = await loadOutputRenderModule();
  const label = await routedTargetLabel(record, addressedSeat);
  printRoutedPromptByFormat(
    { acpxRecordId: record.acpxRecordId, answer, line: routedPromptLine(answer, label) },
    outputPolicy.format,
  );
  if (flags.wait !== false && outputPolicy.format === "text") {
    process.stderr.write(
      `${inCallHomeMode() ? CALL_HOME_WAIT_MODE_LINE : ROUTED_WAIT_MODE_LINE}\n`,
    );
  }
}

/**
 * The direct path after a routed attempt that could not connect: if its wake gate refuses (exit
 * 75), the refusal gains the one sentence that says why a sender is seeing it (CONTRACTS §5.5,
 * A-10) — never in the generic wake text, which is also admit-wake's and atrium's own spawns'.
 */
async function withDirectFallbackRefusal<T>(
  fallback: DirectFallback | undefined,
  record: SessionRecord,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (fallback && error instanceof CapacityRefusedError && error.capacityRefusal.wake) {
      const who = (await seatDisplayName(record)) ?? `session ${record.acpxRecordId.slice(0, 8)}`;
      const sentence = `${error.message.split("\n").slice(1).join("\n")}\n${atriumDownRefusalLine(who)}`;
      throw new CapacityRefusedError({
        tokenLine: error.stderrLine,
        sentence,
        detail: { ...error.capacityRefusal, message: sentence },
      });
    }
    throw error;
  }
}

/**
 * UMQ K3 (CONTRACTS §1.1) — `prompt --no-wait --session-id <id> --batch-file <path|->`: atrium's ONE
 * call for everything waiting for one recipient. A refusal is exit 2 with `acpx: --batch-file <rule>`
 * on stderr, and nothing is submitted. Exit 0 = the owner accepted every member.
 */
async function handleBatchPrompt(
  explicitAgentName: string | undefined,
  promptParts: string[],
  flags: PromptFlags & { batchFile: string },
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const members = await readBatchMembersOrExit(flags, promptParts, globalFlags.cwd);
  validateExplicitCredentialFlags(globalFlags);
  const outputPolicy = resolveRequestedOutputPolicy(globalFlags);
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const { printPromptSessionBanner, printQueuedPromptByFormat } = await loadOutputRenderModule();
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  const batchFlags = await withSessionChangeModel(globalFlags, record.agentCommand);
  const batch = await withBatchMemberModels(members, record.agentCommand);
  await printPromptSessionBanner(record, agent.cwd, outputPolicy.format, outputPolicy.jsonStrict);
  const result = await deliverPrompt({
    sessionId: record.acpxRecordId,
    prompt: batch[0].prompt,
    waitForCompletion: false,
    globalFlags: batchFlags,
    permissionMode,
    permissionPolicy,
    outputPolicy,
    config,
    batch,
  });
  if ("queued" in result) {
    printQueuedPromptByFormat(result, outputPolicy.format);
  }
}

/**
 * brick c005f028 — the flags a turn on an EXISTING session is delivered with: its `--model` through
 * the create's gate (`composeModelForSessionChange`), keyed on the session's own adapter. On pi a
 * bare id becomes the wire id and a `[bracket]` is refused here, before anything is queued; every
 * other harness gets the flags back as they were.
 */
async function withSessionChangeModel(
  globalFlags: GlobalFlags,
  agentCommand: string,
): Promise<GlobalFlags> {
  const model = await composeModelForSessionChange({ agentCommand, model: globalFlags.model });
  return model === globalFlags.model ? globalFlags : { ...globalFlags, model };
}

/**
 * brick c005f028 — a `--batch-file` member carries its OWN per-turn options (atrium's queue kept
 * them from the sender's line), so its model goes through the same gate as a prompt line's.
 */
async function withBatchMemberModels(
  members: BatchFileMember[],
  agentCommand: string,
): Promise<BatchFileMember[]> {
  return await Promise.all(
    members.map(async (member) => {
      const sessionOptions = member.options?.sessionOptions;
      const model = await composeModelForSessionChange({
        agentCommand,
        model: sessionOptions?.model,
      });
      return model === sessionOptions?.model
        ? member
        : {
            ...member,
            options: { ...member.options, sessionOptions: { ...sessionOptions, model } },
          };
    }),
  );
}

async function readBatchMembersOrExit(
  flags: PromptFlags & { batchFile: string },
  promptParts: string[],
  cwd: string,
): Promise<BatchFileMember[]> {
  try {
    assertBatchFileFlags(flags, promptParts);
    const source =
      flags.batchFile === "-"
        ? await readPromptInputFromStdin()
        : await fs.readFile(path.resolve(cwd, flags.batchFile), "utf8").catch(() => {
            throw new BatchFileUsageError(`cannot read ${flags.batchFile}`);
          });
    return parseBatchFile(source);
  } catch (error) {
    if (error instanceof BatchFileUsageError) {
      process.stderr.write(`acpx: ${error.message}\n`);
      process.exit(EXIT_CODES.USAGE);
    }
    throw error;
  }
}

export async function handlePrompt(
  explicitAgentName: string | undefined,
  promptParts: string[],
  flags: PromptFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  if (flags.batchFile !== undefined) {
    await handleBatchPrompt(
      explicitAgentName,
      promptParts,
      { ...flags, batchFile: flags.batchFile },
      command,
      config,
    );
    return;
  }
  const globalFlags = resolveGlobalFlags(command, config);
  // ⚠️ THERE USED TO BE AN ORPHAN HARNESS-CONFIG-DIR SWEEP HERE, ON EVERY PROMPT
  // (brick 433f6bf8). REMOVED 2026-09-30 (brick d1e12500) — DO NOT REBUILD IT
  // ON THIS PATH, OR ANY OTHER REQUEST-SERVING ONE.
  //
  // It called `session.listSessions()`, which hydrates a full `SessionRecord` —
  // message history included, capped at 200 messages but with NO BYTE CAP — for
  // EVERY session on the box, retaining them all in one array. On devbox that
  // load was ~1.57 GB against Node's default ~2 GB heap ceiling, and a V8 fatal
  // OOM is a process abort, not a catchable exception — the `try/catch` around
  // this call that promised "it never fails a prompt" could not help. It
  // OOM-crashed an arbitrary user's or agent's prompt in production TWICE
  // (2026-09-28 05:12Z, 2026-09-30 10:29:57Z), each time consuming its own
  // 6-hour claim so nothing retried the sweep either.
  //
  // The population it existed to reclaim is Pi-only (the config dir is gated on
  // `primerChannel === "config-file"`, which only `pi` declares) and tiny:
  // ~113 Pi sessions in this box's whole lifetime, ~320 KB per leaked dir,
  // ~36 MB worst case — on `/tmp`, which is wiped on every pod restart anyway.
  // The guard's risk (a box-wide OOM crash) exceeded the risk it mitigated
  // (a few tens of MB of self-wiping scratch) by orders of magnitude.
  //
  // `releaseHarnessConfigDir` (this module's terminal-close path, called from
  // `AcpClient.close` and the CLI's `closeSession`) is the mechanism that
  // remains, and it already covers the graceful majority for free. An
  // ungracefully-killed Pi session now leaks one ~320 KB dir until the next pod
  // restart — an accepted trade (Daniel, 2026-09-30). If a backstop for that
  // residue is ever wanted again, it belongs in a separately-spawned, bounded,
  // OFF-request-path job (this box already runs that pattern elsewhere —
  // oom-flight-recorder, a supervised loop from entrypoint-control.sh) that
  // walks sessions WITHOUT hydrating their messages — never back on `prompt`,
  // and never via the unbounded `listSessions()` this comment is here to keep
  // off this path.
  validateExplicitCredentialFlags(globalFlags);
  const outputPolicy = resolveRequestedOutputPolicy(globalFlags);
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  warnReasoningEffortNotRoutable(globalFlags, agent.agentName);
  warnOutputStyleNotSupported(globalFlags, agent.agentName);
  const { printPromptSessionBanner } = await loadOutputRenderModule();
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  await assertExplicitSubscriptionMatchesExistingSession({
    globalFlags,
    record,
    agentName: agent.agentName,
  });
  const turnFlags = await withSessionChangeModel(globalFlags, record.agentCommand);
  const prompt = await readPrompt(promptParts, flags.file, globalFlags.cwd);

  await printPromptSessionBanner(record, agent.cwd, outputPolicy.format, outputPolicy.jsonStrict);
  await sendPromptToRecipient({
    record,
    addressedSeat: addressedSeatIdFromSelector(selector),
    prompt,
    flags,
    globalFlags: turnFlags,
    permissionMode,
    permissionPolicy,
    outputPolicy,
    config,
    command,
  });
}

type SendPromptContext = {
  record: SessionRecord;
  addressedSeat: string | undefined;
  prompt: PromptInput;
  flags: PromptFlags;
  globalFlags: GlobalFlags;
  permissionMode: ReturnType<typeof resolvePermissionMode>;
  permissionPolicy: PermissionPolicy | undefined;
  outputPolicy: ReturnType<typeof resolveRequestedOutputPolicy>;
  config: ResolvedAcpxConfig;
  command: Command;
};

/**
 * UMQ D1 (CONCEPTION §7.2): an AGENT's prompt goes through atrium's message queue, which decides
 * deliver-now vs hold; every other prompt — and an agent's whose atrium cannot be reached — takes the
 * direct path. `shouldRouteAgentPrompt` (prompt-routing.ts) is the one switch.
 */
async function sendPromptToRecipient(context: SendPromptContext): Promise<void> {
  const routed = await maybeRouteAgentPrompt(context);
  if (routed.kind === "sent") {
    await printRoutedSend(context, routed.answer);
    return;
  }
  if (routed.kind === "failed") {
    const { emitCallHomeFailure } = await import("../pod/call-home.js");
    const { format, jsonStrict } = context.outputPolicy;
    emitCallHomeFailure(
      routed.failure,
      format === "json" ? (jsonStrict ? "json-strict" : "json") : "text",
      (line) => void process.stderr.write(`${line}\n`),
      (line) => void process.stdout.write(`${line}\n`),
    );
    process.exitCode = routed.failure.exitCode;
    return;
  }
  await sendPromptDirect(context, routed.kind === "direct" ? routed : undefined);
}

/** Today's path: the wake gate, the owner's queue, the message ledger. */
async function sendPromptDirect(
  context: SendPromptContext,
  fallback: DirectFallback | undefined,
): Promise<void> {
  const { record, addressedSeat, prompt, flags, globalFlags, outputPolicy } = context;
  const { printQueuedPromptByFormat, printServedBelowFloorWarning } =
    await loadOutputRenderModule();
  const messageId = fallback?.messageId ?? flags.messageId;
  const result = await withDirectFallbackRefusal(fallback, record, async () => {
    return await withMessageLedger(
      {
        kind: "prompt",
        to: { session: record.acpxRecordId, seat: addressedSeat ?? record.seatId ?? null },
        addressedAs: addressedSeat === undefined ? "session" : "seat",
        prompt,
        messageId,
      },
      (onSubmitAccepted) =>
        deliverPrompt({
          sessionId: record.acpxRecordId,
          prompt,
          waitForCompletion: flags.wait !== false,
          globalFlags,
          permissionMode: context.permissionMode,
          permissionPolicy: context.permissionPolicy,
          outputPolicy,
          config: context.config,
          messageId,
          onSubmitAccepted,
        }),
    );
  });

  noteDeliveredDirectly(fallback, outputPolicy.format);
  if ("queued" in result) {
    printQueuedPromptByFormat(result, outputPolicy.format, fallback ? { routed: false } : {});
    return;
  }

  maybeEmitQuietPermissionUnavailable({
    result,
    outputPolicy,
    nonInteractivePermissions: globalFlags.nonInteractivePermissions,
  });
  // brick://c327efb5: the turn's own record carries the floor verdict this turn
  // stamped. Surface a served-vs-pinned mismatch HERE — the client process the
  // user actually ran — because the owner-side stderr write never reaches them.
  printServedBelowFloorWarning(result.record, outputPolicy.format, outputPolicy.jsonStrict);
  applyPermissionExitCode(result);

  if (globalFlags.verbose && result.loadError) {
    process.stderr.write(
      `[acpx] session reconnect failed, started fresh session: ${result.loadError}\n`,
    );
  }
}

/** The direct path ran because a routed attempt could not be completed (UMQ D1, CONTRACTS §5.5). */
type DirectFallback = Extract<RoutedPromptOutcome, { kind: "direct" }>;

function noteDeliveredDirectly(fallback: DirectFallback | undefined, format: OutputFormat): void {
  if (fallback && format === "text") {
    process.stderr.write(`${deliveredDirectlyLine(fallback.deliveryId)}\n`);
  }
}

export async function handleExec(
  explicitAgentName: string | undefined,
  promptParts: string[],
  flags: ExecFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  validateExplicitCredentialFlags(globalFlags);

  if (config.disableExec) {
    const outputPolicy = resolveRequestedOutputPolicy(globalFlags);
    if (outputPolicy.format === "json") {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "exec subcommand is disabled by configuration (disableExec: true)",
            data: { acpxCode: "EXEC_DISABLED" },
          },
        })}\n`,
      );
    } else {
      process.stderr.write(
        "Error: exec subcommand is disabled by configuration (disableExec: true)\n",
      );
    }
    process.exitCode = 1;
    return;
  }

  const outputPolicy = resolveRequestedOutputPolicy(globalFlags);
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const prompt = await readPrompt(promptParts, flags.file, globalFlags.cwd);
  const [{ createOutputFormatter }, { runOnce }] = await Promise.all([
    loadOutputModule(),
    loadSessionModule(),
  ]);
  const outputFormatter = createOutputFormatter(outputPolicy.format, {
    suppressReads: outputPolicy.suppressReads,
  });
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  warnReasoningEffortNotRoutable(globalFlags, agent.agentName);
  warnOutputStyleNotSupported(globalFlags, agent.agentName);
  // brick c005f028 — an exec creates its session outside `sessions new`, so its `--model` takes the
  // create's gate here (a raw `--agent` stands it aside, as it does there).
  const execModel = await composeModelForSessionChange({
    agentCommand: agent.agentCommand,
    model: globalFlags.model,
    hasRawAgentOverride: globalFlags.agent !== undefined,
  });
  // §5.3: an exec is a new session — `--cwd` still bases `-f`, but the session starts at the root.
  const execCwd = resolveCreateCwdFromFlags({
    command,
    cwdFlag: agent.cwd,
    jsonStrict: globalFlags.jsonStrict,
  });

  const result = await runOnce({
    agentCommand: agent.agentCommand,
    agentName: agent.agentName,
    cwd: execCwd.cwd,
    prompt,
    mcpServers: config.mcpServers,
    permissionMode,
    nonInteractivePermissions: globalFlags.nonInteractivePermissions,
    permissionPolicy,
    authCredentials: config.auth,
    authPolicy: globalFlags.authPolicy,
    terminal: globalFlags.terminal,
    outputFormatter,
    suppressSdkConsoleErrors: outputPolicy.suppressSdkConsoleErrors,
    timeoutMs: globalFlags.timeout,
    verbose: globalFlags.verbose,
    promptRetries: globalFlags.promptRetries,
    codexSubscriptionCapWeeklyPercent: config.codexSubscriptionCapWeeklyPercent,
    sessionOptions: {
      ...sessionOptionsFromGlobalFlags({ ...globalFlags, model: execModel }),
      disallowedTools: resolveClaudeDefaultDisallowedTools(
        agent.agentCommand,
        globalFlags.disallowedTools,
      ),
    },
  });

  applyPermissionExitCode(result);
}

function printCancelResultByFormat(
  result: { sessionId: string; cancelled: boolean },
  format: OutputFormat,
): void {
  if (
    emitJsonResult(format, {
      action: "cancel_result",
      acpxRecordId: result.sessionId || "unknown",
      cancelled: result.cancelled,
    })
  ) {
    return;
  }

  process.stdout.write(result.cancelled ? "cancel requested\n" : "nothing to cancel\n");
}

/** brick 5c44d8ba: which check vouched for the set — JSON only, and only when the setter said. */
function validatedAgainstField(validatedAgainst: SetValidatedAgainst | undefined): {
  validatedAgainst?: SetValidatedAgainst;
} {
  return validatedAgainst ? { validatedAgainst } : {};
}

function printSetModeResultByFormat(
  modeId: string,
  result: {
    record: SessionRecord;
    resumed: boolean;
    loadError?: string;
    validatedAgainst?: SetValidatedAgainst;
  },
  format: OutputFormat,
): void {
  const advisory = modeAdvisoryLine(modeId);
  if (
    emitJsonResult(format, {
      action: "mode_set",
      modeId,
      resumed: result.resumed,
      ...(advisory ? { advisory } : {}),
      ...validatedAgainstField(result.validatedAgainst),
      acpxRecordId: result.record.acpxRecordId,
      acpxSessionId: result.record.acpSessionId,
      agentSessionId: result.record.agentSessionId,
    })
  ) {
    return;
  }
  process.stdout.write(format === "quiet" ? `${modeId}\n` : `mode set: ${modeId}\n`);
  if (advisory && format !== "quiet") {
    process.stdout.write(`${advisory}\n`);
  }
}

type OwnerRecycleFields = {
  ownerRestarted?: boolean;
  ownerRestartSkipped?: string;
  ownerRebind?: "next-turn";
};

/** The optional owner-recycle fields of a set's JSON result (brick 6e27669f adds `ownerRebind`). */
function ownerRecycleDetailFields(
  result: OwnerRecycleFields,
): Pick<OwnerRecycleFields, "ownerRestartSkipped" | "ownerRebind"> {
  return {
    ...(result.ownerRestartSkipped ? { ownerRestartSkipped: result.ownerRestartSkipped } : {}),
    ...(result.ownerRebind ? { ownerRebind: result.ownerRebind } : {}),
  };
}

function printSetModelResultByFormat(
  modelId: string,
  result: {
    record: SessionRecord;
    resumed: boolean;
    ownerRestarted?: boolean;
    ownerRestartSkipped?: string;
    ownerRebind?: "next-turn";
    reap?: ReapReport;
    validatedAgainst?: SetValidatedAgainst;
    backgroundTasks?: Record<string, unknown>;
    pending?: true;
  },
  format: OutputFormat,
): void {
  if (
    emitJsonResult(format, {
      action: "model_set",
      modelId,
      resumed: result.resumed,
      ...validatedAgainstField(result.validatedAgainst),
      ownerRestarted: result.ownerRestarted ?? false,
      ...ownerRecycleDetailFields(result),
      ...(result.pending ? { pending: true } : {}),
      ...reportOwnerRecycleReap(result.record.acpxRecordId, result.reap, format),
      ...reportSetterBackgroundTasks(
        result.record.acpxRecordId,
        result.backgroundTasks,
        undefined,
        format,
      ),
      acpxRecordId: result.record.acpxRecordId,
      acpxSessionId: result.record.acpSessionId,
      agentSessionId: result.record.agentSessionId,
    })
  ) {
    return;
  }
  process.stdout.write(
    format === "quiet" ? `${modelId}\n` : `model set: ${modelId}${pendingNote(result.pending)}\n`,
  );
}

/** brick e18c10a3 — a set taken while the turn runs is not in force yet; say so. */
function pendingNote(pending: true | undefined): string {
  return pending
    ? " (pending — the session is mid-turn; this turn keeps its current setting, the next turn is served with the new one)"
    : "";
}

function printSetConfigOptionResultByFormat(
  configId: string,
  value: string,
  result: {
    record: SessionRecord;
    resumed: boolean;
    response: { configOptions: unknown[] };
    ownerRestarted?: boolean;
    ownerRestartSkipped?: string;
    ownerRebind?: "next-turn";
    reap?: ReapReport;
    validatedAgainst?: SetValidatedAgainst;
    pending?: true;
  },
  format: OutputFormat,
): void {
  if (
    emitJsonResult(format, {
      action: "config_set",
      configId,
      value,
      resumed: result.resumed,
      ...validatedAgainstField(result.validatedAgainst),
      ownerRestarted: result.ownerRestarted ?? false,
      ...ownerRecycleDetailFields(result),
      ...(result.pending ? { pending: true } : {}),
      ...reportOwnerRecycleReap(result.record.acpxRecordId, result.reap, format),
      configOptions: result.response.configOptions,
      acpxRecordId: result.record.acpxRecordId,
      acpxSessionId: result.record.acpSessionId,
      agentSessionId: result.record.agentSessionId,
    })
  ) {
    return;
  }
  process.stdout.write(
    format === "quiet"
      ? `${value}\n`
      : `config set: ${configId}=${value} (${result.response.configOptions.length} options)${pendingNote(result.pending)}\n`,
  );
}

/**
 * brick://874fee67 — report the outcome, and say the RESTART BEFORE it happens.
 *
 * `pending: true` is the NORMAL post-change state when the agent is working, not
 * an error state: the write is durable and the agent rebinds at the turn
 * boundary. The text says so plainly rather than claiming the style is already
 * in force — the one thing this feature must never do is report a style as
 * active when the running query was built without it.
 */
function printSetOutputStyleResultByFormat(
  outputStyle: string,
  result: {
    record: SessionRecord;
    ownerRestarted?: boolean;
    ownerRestartSkipped?: string;
    ownerRebind?: "next-turn";
    reap?: ReapReport;
    pending?: boolean;
    backgroundTasks?: Record<string, unknown>;
    waitingFor?: LiveBackgroundTask[];
  },
  format: OutputFormat,
): void {
  const pending = result.pending === true;
  if (
    emitJsonResult(format, {
      action: "output_style_set",
      outputStyle,
      ownerRestarted: result.ownerRestarted ?? false,
      ...ownerRecycleDetailFields(result),
      ...reportOwnerRecycleReap(result.record.acpxRecordId, result.reap, format),
      ...reportSetterBackgroundTasks(
        result.record.acpxRecordId,
        result.backgroundTasks,
        result.waitingFor,
        format,
      ),
      pending,
      // The style the CURRENT query was built with — what the session is really
      // running until the recycle lands. Never the harness readback.
      outputStyleApplied: result.record.acpx?.applied_output_style ?? null,
      acpxRecordId: result.record.acpxRecordId,
      acpxSessionId: result.record.acpSessionId,
      agentSessionId: result.record.agentSessionId,
    })
  ) {
    return;
  }
  if (format === "quiet") {
    process.stdout.write(`${outputStyle}\n`);
    return;
  }
  process.stdout.write(
    `output style set: ${outputStyle} (${outputStyleAppliesNote(pending, result.waitingFor, result.backgroundTasks)})\n`,
  );
}

/** When the new style is served — never "on your next message" for a change that waits (7312b7d5). */
function outputStyleAppliesNote(
  pending: boolean,
  waitingFor: LiveBackgroundTask[] | undefined,
  backgroundTasks: Record<string, unknown> | undefined,
): string {
  if (waitingFor) {
    return "waits for the live background tasks to end; the agent keeps its current style until then";
  }
  if (backgroundTasks?.killed === true) {
    return "the agent was restarted to pick this up; conversation preserved";
  }
  return pending
    ? "pending — the agent is mid-turn; it restarts at the end of this turn to pick it up, conversation preserved"
    : "the agent restarts on your next message to pick this up; conversation preserved";
}

export async function handleCancel(
  explicitAgentName: string | undefined,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const { cancelSessionPrompt } = await loadSessionModule();
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);

  const result = await cancelSessionPrompt({
    sessionId: record.acpxRecordId,
    verbose: globalFlags.verbose,
  });
  printCancelResultByFormat(result, globalFlags.format);
}

export async function handleSetMode(
  explicitAgentName: string | undefined,
  modeId: string,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const { setSessionMode } = await loadSessionModule();
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  const result = await setSessionMode({
    sessionId: record.acpxRecordId,
    modeId,
    mcpServers: config.mcpServers,
    nonInteractivePermissions: globalFlags.nonInteractivePermissions,
    authCredentials: config.auth,
    authPolicy: globalFlags.authPolicy,
    terminal: globalFlags.terminal,
    timeoutMs: globalFlags.timeout,
    verbose: globalFlags.verbose,
  });

  if (globalFlags.verbose && result.loadError) {
    process.stderr.write(
      `[acpx] session reconnect failed, started fresh session: ${result.loadError}\n`,
    );
  }

  printSetModeResultByFormat(modeId, result, globalFlags.format);
}

export async function handleSetModel(
  explicitAgentName: string | undefined,
  modelId: string,
  flags: SetConfigFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  assertWhenTasksEndAllowed("model", flags);
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const { setSessionModel } = await loadSessionModule();
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  // brick c005f028 — the create's gate, keyed on the SESSION's adapter: on pi a bare id is
  // composed into the wire id (or refused), never written as typed.
  const model =
    (await composeModelForSessionChange({ agentCommand: record.agentCommand, model: modelId })) ??
    modelId;
  // brick 7312b7d5 K2 — only a provider-route change needs a new process (D1: a same-route model
  // is applied live and ends nothing).
  const gate = await gateSetterChange({
    record,
    explicitAgentName,
    set: { setting: "model", value: modelId },
    writtenValue: model,
    gated: await modelRouteChangeIsGated(record, model, flags),
    flags,
    format: globalFlags.format,
  });
  if (gate.refused) {
    return;
  }
  const result = await setSessionModel({
    sessionId: record.acpxRecordId,
    backgroundTaskConsent: gate.consent,
    modelId: model,
    mcpServers: config.mcpServers,
    nonInteractivePermissions: globalFlags.nonInteractivePermissions,
    authCredentials: config.auth,
    authPolicy: globalFlags.authPolicy,
    terminal: globalFlags.terminal,
    timeoutMs: globalFlags.timeout,
    verbose: globalFlags.verbose,
    // CLI verb: recycle a live idle owner so the change binds on the next turn
    // (refuses with turn-in-flight if a turn is active). acpx-ui shells this.
    recycleOwner: true,
  });

  if (globalFlags.verbose && result.loadError) {
    process.stderr.write(
      `[acpx] session reconnect failed, started fresh session: ${result.loadError}\n`,
    );
  }

  printSetModelResultByFormat(model, result, globalFlags.format);
}

// Dispatch table for config keys that are handled outside the generic ACP config-option
// path. Returns true if the key was handled. Extracted to keep handleSetConfigOption
// under the lint complexity budget.
async function tryHandleSpecialConfigKey(
  configId: string,
  explicitAgentName: string | undefined,
  value: string,
  flags: SetConfigFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<boolean> {
  // The record-edit keys — handled outside the generic ACP config path entirely
  // (each is its own handler). Extracted to keep this dispatcher under the lint
  // complexity budget.
  if (
    await tryHandleRecordEditConfigKey(configId, explicitAgentName, value, flags, command, config)
  ) {
    return true;
  }
  // brick://874fee67 — `set outputStyle <name>` is routed OUT of the generic ACP
  // config path, like `subscription`/`profile` above, for one specific reason:
  // the generic path refuses whenever a turn is in flight, and output style is
  // the one option whose write is accepted at any time (only the owner RECYCLE
  // waits for the turn boundary). Routing it generically would reject a change a
  // user made while their agent was working — which, for turns that run minutes,
  // is most of the time. The `set` verb itself stays generic at the CLI surface;
  // only the dispatch is special.
  if (isOutputStyleConfigKey(configId)) {
    await handleSetOutputStyle(explicitAgentName, value, flags, command, config);
    return true;
  }
  if (isDepthConfigOption(configId)) {
    // brick a3c65f0f — depth on a `mode`-mechanism harness. Extracted to keep this
    // dispatcher under the complexity budget (same pattern as the outputStyle note).
    return await tryHandleDepthConfigKey(explicitAgentName, value, flags, command, config);
  }
  if (isAutoFailoverConfigKey(configId)) {
    await handleSetAutoFailover(explicitAgentName, value, flags, command, config);
    return true;
  }
  if (isAutoSubscriptionConfigKey(configId)) {
    await handleSetAutoSubscription(explicitAgentName, value, flags, command, config);
    return true;
  }
  if (isFableDegradeConfigKey(configId)) {
    await handleSetFableDegrade(explicitAgentName, value, flags, command, config);
    return true;
  }
  return false;
}

export async function handleSetConfigOption(
  explicitAgentName: string | undefined,
  configId: string,
  value: string,
  flags: SetConfigFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  assertWhenTasksEndAllowed(isOutputStyleConfigKey(configId) ? "outputStyle" : undefined, flags);
  if (await tryHandleSpecialConfigKey(configId, explicitAgentName, value, flags, command, config)) {
    return;
  }
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const resolvedConfigId = resolveCompatibleConfigId(agent, configId);
  const { setSessionConfigOption } = await loadSessionModule();
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  const result = await setSessionConfigOption({
    sessionId: record.acpxRecordId,
    configId: resolvedConfigId,
    value,
    mcpServers: config.mcpServers,
    nonInteractivePermissions: globalFlags.nonInteractivePermissions,
    authCredentials: config.auth,
    authPolicy: globalFlags.authPolicy,
    terminal: globalFlags.terminal,
    timeoutMs: globalFlags.timeout,
    verbose: globalFlags.verbose,
    // CLI verb: recycle a live idle owner so a thinking-depth change binds on the
    // next turn (the owner re-asserts its spawn-time effort every turn otherwise,
    // reverting a live set). Scoped to depth options — other config options keep
    // the existing live/direct apply. Refuses with turn-in-flight if active.
    recycleOwner: isDepthConfigOption(resolvedConfigId),
  });

  if (globalFlags.verbose && result.loadError) {
    process.stderr.write(
      `[acpx] session reconnect failed, started fresh session: ${result.loadError}\n`,
    );
  }

  printSetConfigOptionResultByFormat(configId, value, result, globalFlags.format);
}

/**
 * `acpx <agent> set effort <rung>` on a `mode`-mechanism harness (brick a3c65f0f).
 *
 * The record is already resolved (the dispatch needed it to read the mechanism),
 * so this takes it directly. The value is the canonical rung, passed through
 * UNMODIFIED — case-folding a depth value here would mask a caller that disagrees
 * with the vocabulary; the projection refuses non-canonical requests with a reason
 * instead of guessing. The outcome is printed in full because it may legitimately
 * differ from the request (`max` applied as mode `high` on a `[low, high]` ladder
 * is a SUCCESS with a recorded substitution, not an error).
 */
/**
 * `set effort` on a `mode`-mechanism harness (pi) routes here instead of the
 * generic config-option path (brick a3c65f0f). The generic path sends
 * `session/set_config_option {configId:"effort"}`, which pi answers `-32602
 * "Unknown config option: effort"` for, on every rung — the defect the TE
 * measured. The projection lives HERE in acpx — the descriptor declares
 * `depth.mechanism` + `ladder:"acp"`, and the ladder itself is the agent's own
 * advertisement — so acpx-ui only passes the rung through.
 *
 * Config-option harnesses (claude family) and compose-into-id ones (codex) return
 * `false` UNCHANGED: their `set effort` semantics, recycle behaviour and error
 * surface are exactly what they were.
 */
/**
 * The keys that are NOT ACP config options at all: `model` / `subscription` /
 * `profile`. `set subscription <id>` is a record edit (CLAUDE_CONFIG_DIR); `set
 * profile <id>` is the unified credential-move verb (SDK sub1↔sub2). acpx-ui shells exactly these.
 */
async function tryHandleRecordEditConfigKey(
  configId: string,
  explicitAgentName: string | undefined,
  value: string,
  flags: SetConfigFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<boolean> {
  if (configId === "model") {
    await handleSetModel(explicitAgentName, value, flags, command, config);
    return true;
  }
  if (configId === "subscription") {
    await handleSetSubscription(explicitAgentName, value, flags, command, config);
    return true;
  }
  if (configId === "profile") {
    await handleSetProfile(explicitAgentName, value, flags, command, config);
    return true;
  }
  return false;
}

async function tryHandleDepthConfigKey(
  explicitAgentName: string | undefined,
  value: string,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<boolean> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  const mechanism = depthMechanismForAgentCommand(record.agentCommand);
  if (mechanism !== "mode" || !acpxRoutesDepthMechanism(mechanism)) {
    return false;
  }
  await handleSetDepth(record, value, flags, command, config);
  return true;
}

async function handleSetDepth(
  record: SessionRecord,
  value: string,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const { setSessionDepth } = await loadSessionModule();
  const result = await setSessionDepth({
    sessionId: record.acpxRecordId,
    requested: value.trim(),
    mcpServers: config.mcpServers,
    nonInteractivePermissions: globalFlags.nonInteractivePermissions,
    authCredentials: config.auth,
    authPolicy: globalFlags.authPolicy,
    terminal: globalFlags.terminal,
    timeoutMs: globalFlags.timeout,
    verbose: globalFlags.verbose,
  });

  if (globalFlags.verbose && result.loadError) {
    process.stderr.write(
      `[acpx] session reconnect failed, started fresh session: ${result.loadError}\n`,
    );
  }

  printSetDepthResultByFormat(result, globalFlags.format);
}

function printSetDepthResultByFormat(result: SessionSetDepthResult, format: OutputFormat): void {
  const projection = result.projection;
  if (emitJsonResult(format, depthSetJsonPayload(result))) {
    return;
  }
  const served =
    projection.value !== undefined && projection.value !== projection.requested
      ? ` (served as "${projection.value}")`
      : "";
  process.stdout.write(
    format === "quiet"
      ? `${projection.value ?? projection.requested}\n`
      : `thinking depth set: ${projection.requested}${served}${projection.reason ? ` — ${projection.reason}` : ""}\n`,
  );
}

/** The `depth_set` JSON payload — extracted so the printer stays under the lint complexity budget. */
function depthSetJsonPayload(result: SessionSetDepthResult): Record<string, unknown> {
  const projection = result.projection;
  return {
    action: "depth_set",
    requested: projection.requested,
    outcome: projection.kind,
    ...(projection.value !== undefined ? { served: projection.value } : {}),
    ...(projection.appliedId !== undefined ? { appliedModeId: projection.appliedId } : {}),
    ...(projection.reason !== undefined ? { reason: projection.reason } : {}),
    ...validatedAgainstField(result.validatedAgainst),
    acpxRecordId: result.record.acpxRecordId,
    acpSessionId: result.record.acpSessionId,
    agentSessionId: result.record.agentSessionId,
  };
}

// Accept the camelCase config id and the snake/kebab spellings a human is
// likely to type. Deliberately NOT case-folding the VALUE anywhere — only the
// key is normalized here; style names are opaque and case-sensitive.
function isOutputStyleConfigKey(configId: string): boolean {
  const normalized = configId.trim();
  return (
    normalized === OUTPUT_STYLE_CONFIG_ID ||
    normalized === "output_style" ||
    normalized === "output-style"
  );
}

/**
 * brick://874fee67 — `acpx <agent> set outputStyle <name>`.
 *
 * Validated against the session's OWN advertised style list (a record read, so
 * it works with no owner running), then persisted. A live owner rebinds its
 * client at its next turn start, so the write is ACCEPTED whether the owner is
 * idle, mid-turn or has work queued behind the turn.
 */
export async function handleSetOutputStyle(
  explicitAgentName: string | undefined,
  value: string,
  flags: SetConfigFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  // Throws OutputStyleNotSupportedError / OutputStyleUnknownError. Claude Code
  // itself validates nothing here, so this refusal is the only thing standing
  // between a typo and a session that reports a style it does not have.
  assertOutputStyleSupportedForRecord(record, value);
  const gate = await gateSetterChange({
    record,
    explicitAgentName,
    set: { setting: "outputStyle", value },
    writtenValue: value,
    gated: outputStyleChangeIsGated(record, value),
    flags,
    format: globalFlags.format,
  });
  if (gate.refused) {
    return;
  }
  const { setSessionOutputStyle } = await loadSessionModule();
  const result = await setSessionOutputStyle({
    sessionId: record.acpxRecordId,
    outputStyle: value,
    backgroundTaskConsent: gate.consent,
  });
  printSetOutputStyleResultByFormat(
    value,
    { ...result, waitingFor: gate.waitingFor },
    globalFlags.format,
  );
}

function isAutoFailoverConfigKey(configId: string): boolean {
  const normalized = configId.trim();
  return (
    normalized === "auto-failover" ||
    normalized === "auto_failover" ||
    normalized === "autoFailover"
  );
}

function parseAutoFailoverValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (["on", "true", "1", "enabled"].includes(normalized)) {
    return true;
  }
  if (["off", "false", "0", "disabled"].includes(normalized)) {
    return false;
  }
  throw new InvalidArgumentError(
    "auto-failover value must be one of: on, off, true, false, 1, 0, enabled, disabled",
  );
}

export async function handleSetAutoFailover(
  explicitAgentName: string | undefined,
  value: string,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const autoFailover = parseAutoFailoverValue(value);
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  const { setSessionAutoFailover } = await loadSessionModule();
  const result = await setSessionAutoFailover({
    sessionId: record.acpxRecordId,
    autoFailover,
  });
  printSetAutoFailoverResultByFormat(result, globalFlags.format);
}

function printSetAutoFailoverResultByFormat(
  result: { record: SessionRecord; autoFailover: boolean; reap?: ReapReport } & OwnerRecycleFields,
  format: OutputFormat,
): void {
  const label = result.autoFailover ? "on" : "off";
  if (
    emitJsonResult(format, {
      action: "auto_failover_set",
      autoFailover: result.autoFailover,
      // 9df709f4 F6: the same owner outcome every other settings verb reports.
      ownerRestarted: result.ownerRestarted ?? false,
      ...ownerRecycleDetailFields(result),
      ...reportOwnerRecycleReap(result.record.acpxRecordId, result.reap, format),
      acpxRecordId: result.record.acpxRecordId,
      acpxSessionId: result.record.acpSessionId,
      agentSessionId: result.record.agentSessionId,
    })
  ) {
    return;
  }
  process.stdout.write(format === "quiet" ? `${label}\n` : `auto-failover set: ${label}\n`);
}

// brick://4d517be2 — `set auto-subscription on|off` (mirror auto-failover).
function isAutoSubscriptionConfigKey(configId: string): boolean {
  const normalized = configId.trim();
  return (
    normalized === "auto-subscription" ||
    normalized === "auto_subscription" ||
    normalized === "autoSubscription"
  );
}

function parseOnOffValue(value: string, optionLabel: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (["on", "true", "1", "enabled"].includes(normalized)) {
    return true;
  }
  if (["off", "false", "0", "disabled"].includes(normalized)) {
    return false;
  }
  throw new InvalidArgumentError(
    `${optionLabel} value must be one of: on, off, true, false, 1, 0, enabled, disabled`,
  );
}

export async function handleSetAutoSubscription(
  explicitAgentName: string | undefined,
  value: string,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const autoSubscription = parseOnOffValue(value, "auto-subscription");
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  const { setSessionAutoSubscription } = await loadSessionModule();
  const result = await setSessionAutoSubscription({
    sessionId: record.acpxRecordId,
    autoSubscription,
  });
  printOnOffResultByFormat(
    {
      action: "auto_subscription_set",
      key: "autoSubscription",
      value: result.autoSubscription,
      record: result.record,
      reap: result.reap,
      owner: result,
    },
    "auto-subscription",
    globalFlags.format,
  );
}

// brick://4d517be2 — `set fable-degrade on|off` (mirror auto-failover).
function isFableDegradeConfigKey(configId: string): boolean {
  const normalized = configId.trim();
  return (
    normalized === "fable-degrade" ||
    normalized === "fable_degrade" ||
    normalized === "fableDegrade" ||
    normalized === "fable-degrade-ok" ||
    normalized === "fable_degrade_ok" ||
    normalized === "fableDegradeOk"
  );
}

export async function handleSetFableDegrade(
  explicitAgentName: string | undefined,
  value: string,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const fableDegradeOk = parseOnOffValue(value, "fable-degrade");
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  const { setSessionFableDegrade } = await loadSessionModule();
  const result = await setSessionFableDegrade({
    sessionId: record.acpxRecordId,
    fableDegradeOk,
  });
  printOnOffResultByFormat(
    {
      action: "fable_degrade_set",
      key: "fableDegradeOk",
      value: result.fableDegradeOk,
      record: result.record,
      reap: result.reap,
      owner: result,
    },
    "fable-degrade",
    globalFlags.format,
  );
}

function printOnOffResultByFormat(
  payload: {
    action: string;
    key: string;
    value: boolean;
    record: SessionRecord;
    reap?: ReapReport;
    owner: OwnerRecycleFields;
  },
  label: string,
  format: OutputFormat,
): void {
  const state = payload.value ? "on" : "off";
  if (
    emitJsonResult(format, {
      action: payload.action,
      [payload.key]: payload.value,
      // 9df709f4 F6: the same owner outcome every other settings verb reports.
      ownerRestarted: payload.owner.ownerRestarted ?? false,
      ...ownerRecycleDetailFields(payload.owner),
      ...reportOwnerRecycleReap(payload.record.acpxRecordId, payload.reap, format),
      acpxRecordId: payload.record.acpxRecordId,
      acpxSessionId: payload.record.acpSessionId,
      agentSessionId: payload.record.agentSessionId,
    })
  ) {
    return;
  }
  process.stdout.write(format === "quiet" ? `${state}\n` : `${label} set: ${state}\n`);
}

// `acpx <agent> set subscription <id>` — change the session's Claude
// subscription in place (record edit + transcript port; respawn binds it). Cold
// vs live handling lives in setSessionSubscription. Refuses with turn-in-flight
// if a turn is active on the live owner (surfaced to acpx-ui as 409).
export async function handleSetSubscription(
  explicitAgentName: string | undefined,
  subscriptionId: string,
  flags: SetConfigFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  assertWhenTasksEndAllowed("subscription", flags);
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const trimmedId = subscriptionId.trim();
  const registry = loadSubscriptionRegistry();
  const subscription = findSubscription(trimmedId, registry);
  if (!subscription) {
    throw new SubscriptionUnknownError(
      trimmedId,
      registry.subscriptions.map((entry) => entry.id),
    );
  }
  if (isSubscriptionLocked(subscription, registry)) {
    throw new SubscriptionLockedError(trimmedId);
  }
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  const gate = await gateSetterChange({
    record,
    explicitAgentName,
    set: { setting: "subscription", value: subscriptionId },
    writtenValue: trimmedId,
    gated: accountChangeIsGated(record, "subscription", trimmedId),
    flags,
    format: globalFlags.format,
  });
  if (gate.refused) {
    return;
  }
  const { setSessionSubscription } = await loadSessionModule();
  const result = await setSessionSubscription({
    sessionId: record.acpxRecordId,
    subscriptionId: trimmedId,
    verbose: globalFlags.verbose,
    backgroundTaskConsent: gate.consent,
  });
  printSetSubscriptionResultByFormat(result, globalFlags.format);
}

function printSetSubscriptionResultByFormat(
  result: {
    record: SessionRecord;
    from?: string;
    to: string;
    transcriptCopied: boolean;
    ownerRestarted: boolean;
    ownerRestartSkipped?: string;
    ownerRebind?: "next-turn";
    reap?: ReapReport;
    backgroundTasks?: Record<string, unknown>;
  },
  format: OutputFormat,
): void {
  if (
    emitJsonResult(format, {
      action: "subscription_set",
      subscription: result.to,
      from: result.from,
      transcriptCopied: result.transcriptCopied,
      ownerRestarted: result.ownerRestarted,
      ...ownerRecycleDetailFields(result),
      ...reportOwnerRecycleReap(result.record.acpxRecordId, result.reap, format),
      ...reportSetterBackgroundTasks(
        result.record.acpxRecordId,
        result.backgroundTasks,
        undefined,
        format,
      ),
      acpxRecordId: result.record.acpxRecordId,
      acpxSessionId: result.record.acpSessionId,
    })
  ) {
    return;
  }
  if (format === "quiet") {
    process.stdout.write(`${result.to}\n`);
    return;
  }
  const fromLabel = result.from ? `${result.from} → ` : "";
  process.stdout.write(`subscription set: ${fromLabel}${result.to}\n`);
}

// Credential-CLASS guard for a manual profile move. The move must stay within
// the session's adapter/authMode class; its current credential is the same value
// switchSessionAccount resolves as its `from` (pinned profile/subscription, else
// the registry default). If that resolves and crosses adapter/authMode, refuse —
// switchSessionAccount does not assert this for manual moves and a cross-class
// move would wedge auth at the next turn.
// The session's current credential id — the same value switchSessionAccount
// resolves as its `from`: the pinned profile/subscription, else the registry
// default.
function currentCredentialId(record: SessionRecord, registry: ProfileRegistry): string | undefined {
  const options = record.acpx?.session_options;
  const pinned = (options?.profile ?? options?.subscription)?.trim();
  return pinned ? pinned : registry.default;
}

function assertSameCredentialClass(
  record: SessionRecord,
  target: ProfileEntry,
  registry: ProfileRegistry,
): void {
  const currentId = currentCredentialId(record, registry);
  const current = currentId ? findProfile(currentId, registry) : undefined;
  if (!current) {
    return;
  }
  if (current.adapter === target.adapter && current.authMode === target.authMode) {
    return;
  }
  throw new ProfileClassMismatchError({
    targetId: target.id,
    targetAuthMode: target.authMode,
    currentId: current.id,
    currentAuthMode: current.authMode,
  });
}

// `acpx <agent> set profile <id>` — move the session to a different credential
// PROFILE in place (the unified credential move). Like
// `set subscription`, the move is a record edit + transcript port; a respawn
// binds it. Refuses with turn-in-flight if a turn is active on the live owner
// (surfaced to acpx-ui as 409). The credential-CLASS guard below rejects a move
// that would cross adapter/authMode classes (which would otherwise wedge auth at
// the next turn — switchSessionAccount does not assert this for manual moves).
export async function handleSetProfile(
  explicitAgentName: string | undefined,
  profileId: string,
  flags: SetConfigFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  assertWhenTasksEndAllowed("profile", flags);
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const trimmedId = profileId.trim();
  const registry = loadProfileRegistry();
  const target = findProfile(trimmedId, registry);
  if (!target) {
    throw new ProfileUnknownError(
      trimmedId,
      registry.profiles.map((entry) => entry.id),
    );
  }
  assertProfileUnlocked(target, registry);
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  assertSameCredentialClass(record, target, registry);
  const gate = await gateSetterChange({
    record,
    explicitAgentName,
    set: { setting: "profile", value: profileId },
    writtenValue: trimmedId,
    gated: accountChangeIsGated(record, "profile", trimmedId),
    flags,
    format: globalFlags.format,
  });
  if (gate.refused) {
    return;
  }

  const { setSessionProfile } = await loadSessionModule();
  const result = await setSessionProfile({
    sessionId: record.acpxRecordId,
    profileId: trimmedId,
    verbose: globalFlags.verbose,
    backgroundTaskConsent: gate.consent,
  });
  printSetProfileResultByFormat(result, globalFlags.format);
}

function printSetProfileResultByFormat(
  result: {
    record: SessionRecord;
    from?: string;
    to: string;
    transcriptCopied: boolean;
    ownerRestarted: boolean;
    ownerRestartSkipped?: string;
    ownerRebind?: "next-turn";
    reap?: ReapReport;
    backgroundTasks?: Record<string, unknown>;
  },
  format: OutputFormat,
): void {
  if (
    emitJsonResult(format, {
      action: "profile_set",
      profile: result.to,
      from: result.from,
      transcriptCopied: result.transcriptCopied,
      ownerRestarted: result.ownerRestarted,
      ...ownerRecycleDetailFields(result),
      ...reportOwnerRecycleReap(result.record.acpxRecordId, result.reap, format),
      ...reportSetterBackgroundTasks(
        result.record.acpxRecordId,
        result.backgroundTasks,
        undefined,
        format,
      ),
      acpxRecordId: result.record.acpxRecordId,
      acpxSessionId: result.record.acpSessionId,
    })
  ) {
    return;
  }
  if (format === "quiet") {
    process.stdout.write(`${result.to}\n`);
    return;
  }
  const fromLabel = result.from ? `${result.from} → ` : "";
  process.stdout.write(`profile set: ${fromLabel}${result.to}\n`);
}

function printSetMetadataResultByFormat(
  key: string,
  value: string,
  record: SessionRecord,
  format: OutputFormat,
): void {
  if (
    emitJsonResult(format, {
      action: "metadata_set",
      key,
      value,
      acpxRecordId: record.acpxRecordId,
      acpxSessionId: record.acpSessionId,
    })
  ) {
    return;
  }
  process.stdout.write(format === "quiet" ? `${value}\n` : `metadata set: ${key}=${value}\n`);
}

// Self-apply: let a running session set/update its OWN session-record metadata
// (e.g. brick) without an ACP round-trip. Pure record edit: resolve the
// locally-routed session (or one exact global name after a local miss), merge
// the key into a freshly-read record, and persist it.
// acpx-ui reflects the change on its next read; an env-projected key (e.g. $ACPX_BRICK)
// reaches the agent on its NEXT prompt/exec turn (a live process's env cannot be
// mutated in place).
export async function handleSessionsSetMetadata(
  explicitAgentName: string | undefined,
  key: string,
  value: string,
  flags: StatusFlags & { reassign?: boolean },
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const trimmedValue = validateSessionMetadataValue(key, value);
  if (flags.reassign === true && key !== "brick") {
    throw new AcpxOperationalError(
      `--reassign applies only to the brick key (got ${JSON.stringify(key)}).`,
      { outputCode: "USAGE", origin: "cli" },
    );
  }
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  if (key === "brick") {
    // The brick link has ONE writer (fb1a7a9c): a seated record's SEAT is re-pointed and the cache
    // follows with its validation word; a seat-less record's cache is written the same way.
    const validated = await warnIfBrickDoesNotResolve(trimmedValue);
    // Re-pointing a seat that is already on a DIFFERENT brick needs `--reassign` — the same
    // guard `seats set-brick` takes (brick 641ea2f3), because this verb is a second way to do it.
    try {
      await writeBrickLink({
        seatId: record.seatId,
        recordIds: [record.acpxRecordId],
        link: seatBrickLinkFromRef(trimmedValue, validated),
        reassign: flags.reassign === true,
      });
    } catch (error) {
      if (error instanceof SeatBrickReassignRequiredError) {
        // The SAME refusal `seats set-brick` renders — envelope fields and exit code 1 — not a
        // generic USAGE error, so a caller maps one shape for both verbs (brick 641ea2f3).
        if (
          !emitJsonResult(globalFlags.format, {
            ok: false,
            code: error.code,
            error: error.message,
            ...error.refusalFields(),
          }) &&
          globalFlags.format !== "quiet"
        ) {
          process.stderr.write(`sessions set-metadata: ${error.code}: ${error.message}\n`);
        }
        process.exitCode = 1;
        return;
      }
      throw error;
    }
  } else {
    // Brick 24023bc1: the ONE key, on the record as it stands on disk under its lock — never `record` (read
    // before the lock) written back.
    await writeMetadataKeyOnFreshRecord(record, key, trimmedValue);
  }
  printSetMetadataResultByFormat(key, trimmedValue, record, globalFlags.format);
}

async function tryListAgentSessions(
  agent: ResolvedAgentInvocation,
  flags: SessionsListFlags,
  globalFlags: ReturnType<typeof resolveGlobalFlags>,
  config: ResolvedAcpxConfig,
): Promise<SessionListResult | "spawn-failed"> {
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const { listAgentSessions } = await loadSessionModule();
  try {
    return await listAgentSessions({
      agentCommand: agent.agentCommand,
      agentName: agent.agentName,
      cwd: agent.cwd,
      cursor: flags.cursor,
      filterCwd: resolveSessionListFilterCwd(flags, agent.cwd),
      mcpServers: config.mcpServers,
      permissionMode,
      nonInteractivePermissions: globalFlags.nonInteractivePermissions,
      permissionPolicy,
      authCredentials: config.auth,
      authPolicy: globalFlags.authPolicy,
      terminal: globalFlags.terminal,
      timeoutMs: globalFlags.timeout,
      verbose: globalFlags.verbose,
    });
  } catch (error) {
    if (error instanceof AgentSpawnError) {
      return "spawn-failed";
    }
    throw error;
  }
}

export async function handleSessionsList(
  explicitAgentName: string | undefined,
  flags: SessionsListFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const filterCwd = resolveSessionListFilterCwd(flags, agent.cwd);

  if (flags.local) {
    if (flags.cursor) {
      throw new InvalidArgumentError("--cursor cannot be combined with --local");
    }
    await printLocalSessionsList(
      agent.agentCommand,
      agent.agentName,
      filterCwd,
      globalFlags.format,
      flags.includeByways === true,
      globalFlags.jsonStrict === true,
    );
    return;
  }

  const [result, { printAgentSessionsByFormat }] = await Promise.all([
    tryListAgentSessions(agent, flags, globalFlags, config),
    loadOutputRenderModule(),
  ]);

  if (!result || result === "spawn-failed") {
    if (result !== "spawn-failed" && (flags.cursor || flags.filterCwd)) {
      throw new Error(
        `Agent command "${agent.agentCommand}" does not advertise sessionCapabilities.list; cannot use agent-side session/list filters`,
      );
    }
    await printLocalSessionsList(
      agent.agentCommand,
      agent.agentName,
      undefined,
      globalFlags.format,
      flags.includeByways === true,
      globalFlags.jsonStrict === true,
    );
    return;
  }

  printAgentSessionsByFormat(result, globalFlags.format);
}

// D1 / KD-5 (brick://53437107) — the opt-in strict exit for `--fail-on-undelivered`.
//
// The DEFAULT stays 0 on a successful close even when custody was lost, and that
// is an orchestrator decision rather than a preference: many fleet call-sites run
// `sessions close` under `set -e` as their final act, so a non-zero default would
// abort wrap-ups fleet-wide. A safety fix must not become an availability
// regression — the thing that was missing here was SIGNAL, not exit status.
const UNDELIVERED_CUSTODY_EXIT_CODE = 3;

// brick b10cf6a3 — THE CLOSE'S EXIT TELLS WHAT THE RECORD SAYS, NOT THAT closeSession() RETURNED. Exit 0 only when
// the immediate post-write re-read of `<id>.json` (brick 1bfb95ed deliverable 4) reads `closed: true`. Anything else
// exits this code: the re-read FAILED (missing file, invalid JSON — we closed it but could not verify what landed), or
// it READ `closed:false` / an absent key / a non-boolean (a writer put it back, or the write never landed — the
// session is NOT closed). One code for both because the caller's move is the same — do not assume it is closed,
// read the record, repeat the close — and it is the code a fleet caller already learned for "the close is not
// confirmed". Not 1 (a generic failure names nothing), not 3/4/5/7 (taken: custody, no session, permission, live
// background tasks), not 75 (temporary-and-NOTHING-RAN: a close that wrote scalars did run). There is no flag that
// suppresses it, and `printClosedSessionByFormat` says which of the two it was, on stderr and in `--format json`.
// Distinct from UNDELIVERED_CUSTODY_EXIT_CODE: that is a default-off opt-in signal about messages.
const CLOSE_READBACK_FAILED_EXIT_CODE = 6;

export async function handleSessionsClose(
  explicitAgentName: string | undefined,
  sessionName: string | undefined,
  flags: SessionsCloseFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const [
    { requestSessionClose },
    { printClosedSessionByFormat, printScheduledCloseByFormat, warnUndeliveredCustody },
  ] = await Promise.all([loadSessionModule(), loadOutputRenderModule()]);
  const mode = sessionCloseMode(flags);

  const selector = resolveSessionTargetSelector({ flags, command, positionalName: sessionName });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);

  // A-16 (R2-1): in local mode a session whose lease names a pod not proven gone is NOT closed here —
  // `pod_starting … phase=turnover` (exit 75), decided before anything is touched: no drain, no
  // `close_session`, no `closed` / `closed_at` / pid fields written. (`set-metadata` is class `record`
  // and stays as it is.)
  await refuseWakeWhilePodNotGone(record.acpxRecordId);

  // Brick 6867bbfc D6 — AFTER the record resolves (so `--seat` targets are covered) and BEFORE
  // anything is touched: a refusal drains nothing, stops no owner, writes no record.
  const bywayRefusal = bywayCloseRefusal(record);
  if (bywayRefusal) {
    emitBywayCloseRefusal(bywayRefusal, globalFlags.format);
    return;
  }

  // brick 2587d30e (addressing v3 §8.3) — same rule: decided before anything is touched.
  if (
    await refuseCloseOverOpenPersonRequests({
      record,
      force: flags.force,
      format: globalFlags.format,
      verbose: globalFlags.verbose,
    })
  ) {
    return;
  }

  // brick ad6ba1c2 (Contract C2) — same rule as the byway guard: decided BEFORE anything is
  // touched. A refusal drains nothing, sends no close_session, signals nothing, writes no record.
  const { refusal, gate, answer } = await evaluateBackgroundTaskGate({
    record,
    killBackgroundTasks: flags.killBackgroundTasks,
    explicitAgentName,
    verb: "close",
    retryArgs: closeRetryArgs(flags),
  });
  if (refusal) {
    emitLiveBackgroundTasksRefusal(refusal, globalFlags.format);
    return;
  }

  // Commander maps `--no-drain` onto `flags.drain === false`; absent means the
  // barrier runs.
  const refusalContext = {
    record,
    explicitAgentName,
    verb: "close" as const,
    retryArgs: closeRetryArgs(flags),
  };
  const requested = await closeOrRefuseLate(globalFlags.format, refusalContext, () =>
    requestSessionClose(record.acpxRecordId, {
      mode,
      killBackgroundTasks: flags.killBackgroundTasks === true,
      drain: flags.drain !== false,
      drainTimeoutMs: flags.drainTimeout,
      verbose: globalFlags.verbose,
      taskContext: gateTaskContext(answer, record.acpSessionId),
      // v3.1 (§6.4): an UNFORCED close re-checks inside its drain, abortably.
      checkBackgroundTasks: flags.killBackgroundTasks !== true,
    }),
  );
  if (!requested) {
    return;
  }
  // brick 9d34a178 — scheduled for the end of the turn: nothing was closed yet, so there is no
  // drain, read-back or reap to report; the owner performs and logs those when the turn ends.
  if (requested.deferred) {
    printScheduledCloseByFormat(requested.scheduled, globalFlags.format);
    return;
  }
  const closed = requested.closed;
  printClosedSessionByFormat(
    closed.record,
    closed.drain,
    closed.recordClosedState,
    globalFlags.format,
    {
      ownerStopped: closed.ownerStopped,
      ownerStopSkipped: closed.ownerStopSkipped,
      adapterKill: closed.adapterKill,
    },
    backgroundTasksJson(gate, closed.reap, closed.ownerStopped, closed.lateTasks),
  );
  reportBackgroundTaskOutcome(
    record.acpxRecordId,
    gate,
    closed.reap,
    globalFlags.format,
    closed.lateTasks,
  );
  warnUncheckedBackgroundTasks(record.acpxRecordId, answer);

  applyCloseExitCode(closed, record, flags, warnUndeliveredCustody);
}

/** brick 9d34a178 — `--now` and `--after-turn` are opposites; refused before anything resolves. */
function sessionCloseMode(flags: SessionsCloseFlags): "default" | "now" | "after-turn" {
  if (flags.now === true && flags.afterTurn === true) {
    throw new InvalidArgumentError("--now and --after-turn cannot be combined");
  }
  if (flags.now === true) {
    return "now";
  }
  return flags.afterTurn === true ? "after-turn" : "default";
}

/**
 * brick ad6ba1c2 v3.1 — runs a close that may REFUSE from inside its drain (a task started after the
 * upfront gate): the refusal is emitted exactly like the gate's (exit 7) and `undefined` returned.
 * brick 9d34a178 — likewise a deferral the live owner could not record (exit 1, nothing touched).
 */
async function closeOrRefuseLate<T>(
  format: OutputFormat,
  refusalContext: Parameters<typeof backgroundTasksRefusal>[0],
  run: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error && error.name === "LiveBackgroundTasksDuringCloseError") {
      const { tasks } = error as Error & { tasks: LiveBackgroundTask[] };
      emitLiveBackgroundTasksRefusal(backgroundTasksRefusal(refusalContext, tasks), format);
      return undefined;
    }
    if (error instanceof Error && error.name === "DeferredCloseUnavailableError") {
      emitDeferredCloseUnavailable(error, refusalContext.record.acpxRecordId, format);
      return undefined;
    }
    throw error;
  }
}

function emitDeferredCloseUnavailable(error: Error, sessionId: string, format: OutputFormat): void {
  const code = "DEFERRED_CLOSE_UNAVAILABLE";
  if (!emitJsonResult(format, { ok: false, code, error: error.message, sessionId })) {
    if (format !== "quiet") {
      process.stderr.write(`sessions close: ${code}: ${error.message}\n`);
    }
  }
  process.exitCode = 1;
}

/** Rendered in the seat refusals' shape (`seats-command.ts` `runSeatMutation`): exit 1. */
function emitBywayCloseRefusal(refusal: BywayCloseRefusal, format: OutputFormat): void {
  const { code, message, sessionId, sourceSessionId } = refusal;
  if (!emitJsonResult(format, { ok: false, code, error: message, sessionId, sourceSessionId })) {
    if (format !== "quiet") {
      process.stderr.write(`sessions close: ${code}: ${message}\n`);
    }
  }
  process.exitCode = 1;
}

// The close call itself already succeeded (it would have thrown otherwise);
// a failed read-back is a SEPARATE fact — we closed it but could not verify
// what landed — and must surface as its own non-zero, never a silent exit 0
// (brick 1bfb95ed deliverable 4). Split out of handleSessionsClose to keep
// that function's own complexity under the lint ceiling.
export function applyCloseExitCode(
  closed: Awaited<ReturnType<SessionModule["closeSession"]>>,
  record: SessionRecord,
  flags: SessionsCloseFlags,
  warnUndeliveredCustody: OutputRenderModule["warnUndeliveredCustody"],
): void {
  if (!recordReadsClosed(closed.recordClosedState)) {
    process.exitCode = CLOSE_READBACK_FAILED_EXIT_CODE;
  }

  if (closed.drain.undelivered.length > 0) {
    warnUndeliveredCustody(record.acpxRecordId, closed.drain);
    if (flags.failOnUndelivered) {
      process.exitCode = UNDELIVERED_CUSTODY_EXIT_CODE;
    }
  }
}

// The first turn of a `--from-template` spawn. Precedence: the explicit first turn
// (--prompt / --prompt-file, already read and validated)  ▷  --no-prompt (none)  ▷  the
// template's stored auto_prompt  ▷  nothing. A blank stored prompt means no fire.
function resolveTemplateFirstTurn(
  flags: SessionsNewFlags,
  firstTurn: HandoffPrompt | undefined,
  source: SessionRecord,
): HandoffPrompt | undefined {
  if (firstTurn) {
    return firstTurn;
  }
  if (flags.prompt === false) {
    return undefined;
  }
  const stored = source.template?.auto_prompt;
  return stored?.trim()
    ? { prompt: textPrompt(stored), source: "the template's stored auto-prompt" }
    : undefined;
}

/**
 * Brick b40a9a5d — every `sessions new` refusal the first turn or `--no-parent` adds, all
 * decided from the flags alone, BEFORE anything is read or created.
 */
function refuseNewSessionFlagCombinations(flags: SessionsNewFlags): void {
  refuseNoParentWithParentFlag(flags);
  refuseFavoriteOnSeatFlag(flags);
  refuseFirstTurnCombinations(flags);
}

function refuseNoParentWithParentFlag(flags: SessionsNewFlags): void {
  if (flags.parent !== false) {
    return;
  }
  const given = givenParentFlags(flags);
  if (given.seat || given.url || given.id) {
    throw new InvalidArgumentError(
      "--no-parent cannot be combined with --parent-seat, --parent-session-url or --parent-id",
    );
  }
}

// ⚠️ EVERY COMMAND THESE REFUSALS ADVISE MUST DO THE RIGHT THING WHEN RUN LITERALLY (TE F3,
// brick b40a9a5d): the first `--from` advice was a bare `sessions handover --brief <file>`, which
// hands over the CALLER's own seat — run as printed, it retired the parent agent itself.
// `test/sessions-new-first-turn.test.ts` executes the printed handover command and asserts the
// caller's seat is untouched; keep `--session-id <from>` in it.
function refuseFirstTurnCombinations(flags: SessionsNewFlags): void {
  const hasFirstTurn = flags.promptTextGiven === true || flags.promptFile !== undefined;
  if (!hasFirstTurn) {
    return;
  }
  if (flags.noPromptGiven === true) {
    throw new InvalidArgumentError("--no-prompt cannot be combined with --prompt or --prompt-file");
  }
  const file = advisedPromptFile(flags);
  if (flags.seat !== undefined) {
    throw new InvalidArgumentError(
      `--prompt/--prompt-file cannot be combined with --seat: a session created into a seat is ` +
        `PREPARED, not active. Create it without a first turn (\`acpx sessions new --seat ` +
        `${flags.seat}\`), activate it (\`acpx sessions activate ${flags.seat} <new session id>\`), ` +
        `then \`acpx prompt --seat ${flags.seat} --no-wait -f ${file}\`.`,
    );
  }
  if (flags.from !== undefined) {
    const from = parseSessionIdFromUrl(flags.from) ?? flags.from;
    throw new InvalidArgumentError(
      `--prompt/--prompt-file cannot be combined with --from. To hand ${from}'s seat to a ` +
        `successor: \`acpx sessions handover --session-id ${from} --brief ${file}\` — the ` +
        `successor is sent a standard prompt POINTING AT the brief, not the brief itself as its ` +
        `first turn. By hand: \`acpx sessions new --from ${from}\`, then \`acpx sessions ` +
        `activate <seat> <new session id>\`, then \`acpx prompt --seat <seat> --no-wait -f ${file}\`.`,
    );
  }
}

// The brief as the advice should name it: the resolved absolute path of `--prompt-file`, else a
// placeholder for an inline `--prompt` (which has no file to point at).
function advisedPromptFile(flags: SessionsNewFlags): string {
  if (flags.promptFile === undefined || flags.promptFile === "-") {
    return "<file>";
  }
  return path.resolve(process.cwd(), flags.promptFile);
}

/** F1 — `--favorite` with an explicit `--seat` is refused as USAGE here, before any read. The
 *  `--from`-into-its-seat case needs the old record and is refused in `createSessionFromNewFlags`. */
function refuseFavoriteOnSeatFlag(flags: SessionsNewFlags): void {
  if (flags.favorite === true && flags.seat !== undefined) {
    throw new InvalidArgumentError(favoriteOnJoinMessage(flags.seat));
  }
}

function favoriteOnJoinMessage(seatId: string): string {
  return (
    `--favorite cannot be combined with joining seat ${seatId} (--seat, or --from into the old ` +
    `session's seat): it stars a seat only when \`sessions new\` creates one. Star an existing ` +
    `seat with \`acpx seats favorite ${seatId} --on\`.`
  );
}

/** The first-turn half of `sessions new`'s flags, in the shape `resolveHandoffPrompt` reads. */
function firstTurnFlags(flags: SessionsNewFlags): { prompt?: string; promptFile?: string } {
  return {
    prompt: typeof flags.prompt === "string" ? flags.prompt : undefined,
    promptFile: flags.promptFile,
  };
}

/**
 * Enqueue a just-created session's first turn and report the outcome instead of throwing.
 *
 * The session is real and promptable whatever happens here, so a failed enqueue does NOT
 * close it — `sessions copy` leaves its copy in place on the same failure (measured, brick
 * b40a9a5d). It exits with the code the failure would have exited with, names the new seat
 * and session on stderr, and lets the caller print ONE result line carrying
 * `promptQueued: false` (copy prints the created line and then a second, error line).
 */
async function queueFirstTurn(
  created: SessionRecord,
  firstTurn: HandoffPrompt,
  kind: MessageLedgerKind,
  command: Command,
  config: ResolvedAcpxConfig,
  createdModel?: string,
): Promise<FirstTurnOutcome> {
  try {
    await deliverHandoffPrompt(created, firstTurn.prompt, kind, command, config, createdModel);
    if (resolveGlobalFlags(command, config).format === "text") {
      // Names the file actually sent (TE F2): the line a caller reads to catch a wrong brief.
      const from = firstTurn.source ? ` (from ${firstTurn.source})` : "";
      process.stderr.write(`[acpx] first turn queued${from}\n`);
    }
    return { promptQueued: true };
  } catch (error) {
    const normalized = normalizeOutputError(error, { origin: "cli" });
    const globalFlags = resolveGlobalFlags(command, config);
    const { printFirstTurnNotQueued } = await loadOutputRenderModule();
    printFirstTurnNotQueued(
      created,
      normalized.message,
      globalFlags.format,
      globalFlags.jsonStrict,
    );
    process.exitCode = exitCodeForOutputErrorCode(normalized.code);
    return {
      promptQueued: false,
      promptError: { code: normalized.code, message: normalized.message },
    };
  }
}

// `sessions new --from-template <id>` instantiates a working session from a saved
// template (a copy whose source must be a template), then auto-fires the template's
// stored prompt into the child so it starts work immediately (the warm-worker
// northstar). The auto-fire lives HERE (the --from-template wrapper), NOT in shared
// runSessionCopy — acpx-ui's UI path shells out to the low-level `sessions copy`
// (which routes through runSessionCopy) and fires its own dialog prompt via the
// server's `if (prompt)`, so an auto-fire inside runSessionCopy would double-fire on
// the UI path (K4).
async function handleSessionsNewFromTemplate(
  explicitAgentName: string | undefined,
  flags: SessionsNewFlags,
  firstTurn: HandoffPrompt | undefined,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  // Caller guards on flags.fromTemplate !== undefined before dispatching here.
  const fromTemplate = flags.fromTemplate as string;
  const globalFlags = resolveGlobalFlags(command, config);
  // Resolve the selector here (id-first → slug) so we can stamp the RESOLVED
  // immutable record id as template_source (provenance must point at the concrete
  // version actually spawned from, not the raw slug/arg) and print the selector
  // kind. runSessionCopy re-resolves the concrete id (exact-id match → the same
  // record) and still gates it through assertTemplateSource.
  const { record: resolvedSource, selectorKind } = await resolveTemplateSelector(fromTemplate);
  if (globalFlags.verbose) {
    const via =
      selectorKind === "slug" ? `slug (version ${resolvedSource.template?.version ?? "?"})` : "id";
    process.stderr.write(
      `[acpx] --from-template '${fromTemplate}' → ${resolvedSource.acpxRecordId} via ${via}\n`,
    );
  }
  const { created, source, requestedCwd, copyModel } = await runSessionCopy(
    explicitAgentName,
    templateCopyFlags(flags, resolvedSource.acpxRecordId),
    command,
    config,
    true,
    // A `spawn_key` reservation's publisher, or atrium, queues that spawn's first turn itself.
    (source) =>
      !firstMessageIsAtriums(flags) &&
      flags.metadata?.spawn_key === undefined &&
      resolveTemplateFirstTurn(flags, firstTurn, source) !== undefined,
  );
  const outcome = await queueTemplateFirstTurn(
    { created, source, fromTemplate, flags, firstTurn, copyModel },
    command,
    config,
  );
  const { printCopiedSessionByFormat } = await loadOutputRenderModule();
  printCopiedSessionByFormat(
    created,
    source,
    globalFlags.format,
    outcome,
    requestedCwd,
    undefined,
    atriumsTemplatePrompt(flags, firstTurn, source),
  );
}

/** C1.3 — the template's first turn as text, when atrium (not acpx) queues it. */
function atriumsTemplatePrompt(
  flags: SessionsNewFlags,
  firstTurn: HandoffPrompt | undefined,
  source: SessionRecord,
): string | undefined {
  if (!firstMessageIsAtriums(flags)) {
    return undefined;
  }
  const prompt = resolveTemplateFirstTurn(flags, firstTurn, source);
  return prompt ? promptToDisplayText(prompt.prompt) : undefined;
}

function templateCopyFlags(flags: SessionsNewFlags, templateId: string): SessionsCopyFlags {
  return {
    from: templateId,
    recordId: flags.recordId,
    name: flags.name,
    // Mark this child as a template-spawn (vs a plain fork): a normal
    // `sessions copy`/`fork` writes the same parent_session_id +
    // forked_from_session_id, so the board needs an explicit discriminator
    // to place it under its creator with a "from template" provenance badge.
    // Only the --from-template path sets it; plain copy/fork never does.
    // template_source = the RESOLVED immutable id (not the raw arg) so a child
    // spawned by slug records the concrete version it actually came from.
    metadata: { ...flags.metadata, template_source: templateId },
    brick: flags.brick,
    os: flags.os,
    parentId: flags.parentId,
    parentSessionUrl: flags.parentSessionUrl,
    parentSeat: flags.parentSeat,
    noParent: flags.parent === false,
    favorite: flags.favorite,
  };
}

// The template spawn's first turn: the caller's (replacing the stored auto-prompt), else the
// stored one, else none — and never for a `spawn_key` reservation, whose publisher (acpx-ui's
// spawn path) fires its own prompt.
async function queueTemplateFirstTurn(
  spawn: {
    created: SessionRecord;
    source: SessionRecord;
    fromTemplate: string;
    flags: SessionsNewFlags;
    firstTurn: HandoffPrompt | undefined;
    copyModel: string | undefined;
  },
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<FirstTurnOutcome | undefined> {
  const prompt = resolveTemplateFirstTurn(spawn.flags, spawn.firstTurn, spawn.source);
  if (spawn.firstTurn && spawn.source.template?.auto_prompt?.trim()) {
    noteTemplateAutoPromptReplaced(spawn.fromTemplate, resolveGlobalFlags(command, config));
  }
  if (!prompt || templateFirstTurnIsNotOurs(spawn)) {
    return undefined;
  }
  return await queueFirstTurn(
    spawn.created,
    prompt,
    "template-prompt",
    command,
    config,
    spawn.copyModel,
  );
}

/** A `spawn_key` reservation's publisher, or atrium (C1.3), queues this spawn's first turn itself. */
function templateFirstTurnIsNotOurs(spawn: {
  created: SessionRecord;
  flags: SessionsNewFlags;
}): boolean {
  return spawn.created.metadata?.spawn_state === "pending" || firstMessageIsAtriums(spawn.flags);
}

// HoD ruling R2 (brick b40a9a5d): replacing is the contract, but a discarded stored prompt may
// be the template's whole role brief — say so, once, where the caller can see it.
function noteTemplateAutoPromptReplaced(fromTemplate: string, globalFlags: GlobalFlags): void {
  if (globalFlags.jsonStrict && globalFlags.format === "json") {
    return;
  }
  process.stderr.write(
    `[acpx] --from-template ${fromTemplate}: its stored auto-prompt was REPLACED by ` +
      `--prompt/--prompt-file and is not sent\n`,
  );
}

// C6.2 — at most once. atrium's pass-through sends every create with a record id it chose
// (`--record-id`) and its call id (`--created-by-call`), stored as `metadata.created_by_call` in the
// same write as the rest of the record. A retry after a lost answer finds that record and is
// answered with it, exactly as the first create answered; nothing is written twice.
const CREATED_BY_CALL_KEY = "created_by_call";
const CREATED_BY_REQUEST_KEY = "created_by_request";

/** The flags with `metadata.created_by_call` set — or a usage refusal (exit 2, nothing created). */
function withCreatedByCall<
  F extends { createdByCall?: string; recordId?: string; metadata?: Record<string, string> },
>(flags: F, fileDigests?: Readonly<Record<string, string>>): F {
  for (const key of [CREATED_BY_CALL_KEY, CREATED_BY_REQUEST_KEY]) {
    if (flags.metadata && key in flags.metadata) {
      throw new InvalidArgumentError(
        `--metadata ${key}=… is reserved: it is written only by --created-by-call`,
      );
    }
  }
  if (flags.createdByCall === undefined) {
    return flags;
  }
  if (flags.recordId === undefined) {
    throw new InvalidArgumentError("--created-by-call requires --record-id");
  }
  return {
    ...flags,
    metadata: {
      ...flags.metadata,
      [CREATED_BY_CALL_KEY]: flags.createdByCall,
      [CREATED_BY_REQUEST_KEY]: createRequestFingerprint(process.argv.slice(2), fileDigests),
    },
  };
}

/** The record this very call already created, when `--record-id` names one with the same call id. */
async function createdByThisCall(
  flags: {
    createdByCall?: string;
    recordId?: string;
  },
  fileDigests?: Readonly<Record<string, string>>,
): Promise<SessionRecord | undefined> {
  if (flags.createdByCall === undefined || flags.recordId === undefined) {
    return undefined;
  }
  let existing: SessionRecord;
  try {
    existing = await resolveSessionRecord(flags.recordId);
  } catch {
    return undefined;
  }
  if (!isThisCallsRecord(existing, flags)) {
    return undefined;
  }
  assertSameRequest(existing, fileDigests);
  return existing;
}

function isThisCallsRecord(
  record: SessionRecord,
  flags: { createdByCall?: string; recordId?: string },
): boolean {
  return (
    record.acpxRecordId === flags.recordId &&
    record.metadata?.[CREATED_BY_CALL_KEY] === flags.createdByCall
  );
}

/**
 * M-2: only an IDENTICAL request gets the first answer. A record without a fingerprint (made before
 * this check existed) cannot prove it, so it is refused too — never a silent "close enough".
 */
function assertSameRequest(
  record: SessionRecord,
  fileDigests?: Readonly<Record<string, string>>,
): void {
  if (
    !createRequestMatches(
      record.metadata?.[CREATED_BY_REQUEST_KEY],
      process.argv.slice(2),
      fileDigests,
    )
  ) {
    throw createReplayMismatchError(record.acpxRecordId);
  }
}

/**
 * A create whose first message atrium queues itself (C1.3, C6.2): an automated start (`--sleeping`)
 * or a pass-through (`--created-by-call`). For a copy acpx returns the fork notice in its answer and
 * posts nothing, and refuses a `--prompt`. ⚠️ `sessions new --sleeping --prompt` in pod mode is
 * different: acpx still posts that prompt itself.
 */
function firstMessageIsAtriums(flags: { sleeping?: boolean; createdByCall?: string }): boolean {
  return flags.sleeping === true || flags.createdByCall !== undefined;
}

// UMQ K7 (CONCEPTION §6.1) — hidden `sessions new|copy --sleeping`. It allocates nothing (no adapter,
// no `session/new`, no fork, no model apply), so neither verb is gated; that is exactly why it is
// accepted only from atrium's automated starts, not as a queued fan-out for agents (decision 8).
const SLEEPING_NEEDS_AUTOMATION_MESSAGE =
  "acpx: --sleeping is for atrium's automated starts (ACPX_ADMISSION_CLASS=automation)";

/** Exit 2, nothing created: the class check, then every flag that would start or feed an agent. */
function refuseSleepingMisuse(refused: Readonly<Record<string, boolean>>): void {
  if (declaredAdmissionClass() !== "automation") {
    throw new InvalidArgumentError(SLEEPING_NEEDS_AUTOMATION_MESSAGE);
  }
  for (const [flag, given] of Object.entries(refused)) {
    if (given) {
      throw new InvalidArgumentError(
        `--sleeping cannot be combined with ${flag}: a sleeping session's opening prompt is atrium's message`,
      );
    }
  }
}

export async function handleSessionsNew(
  explicitAgentName: string | undefined,
  flags: SessionsNewFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  flags = withCreatedByCall(flags);
  if (await answeredAsReplay(flags, command, config)) {
    return;
  }
  // C1.3 — in pod mode every create is record-only, so `--sleeping` is what every form already is.
  if (flags.sleeping === true && !isRecordOnlyCreate()) {
    refuseSleepingMisuse({
      "--prompt": flags.promptTextGiven === true,
      "--prompt-file": flags.promptFile !== undefined,
      "--from": flags.from !== undefined,
      "--seat": flags.seat !== undefined,
      "--from-template": flags.fromTemplate !== undefined,
      "--resume-session": flags.resumeSession !== undefined,
    });
  }
  refuseFromWithTemplate(flags);
  refuseNewSessionFlagCombinations(flags);
  // Brick b40a9a5d decision 1 — the first turn is read and validated HERE, before anything
  // is created: a missing, unreadable or empty prompt leaves no record and no seat behind.
  const firstTurn = await resolveHandoffPrompt(firstTurnFlags(flags));
  // `sessions new --from-template <id>` instantiates a working session from a
  // saved template. It is a copy whose source must be a template; the copy
  // inherits the template's agent type + context and is itself a normal open
  // session (createSession never carries the template marker forward). Routes
  // through the shared copy core so it reuses native deep-copy, the agent-type
  // lock, and cwd/lineage handling rather than the fresh-session path.
  if (flags.fromTemplate !== undefined) {
    await handleSessionsNewFromTemplate(explicitAgentName, flags, firstTurn, command, config);
    return;
  }

  const { created, agentName, globalFlags, requestedCwd, createdModel } =
    await createSessionFromNewFlags(
      explicitAgentName,
      flags,
      command,
      config,
      firstTurn !== undefined,
    );
  const { printCreatedSessionBanner, printNewSessionByFormat } = await loadOutputRenderModule();

  printCreatedSessionBanner(created, agentName, globalFlags.format, globalFlags.jsonStrict);

  if (globalFlags.verbose) {
    process.stderr.write(`[acpx] created session: ${created.acpxRecordId}\n`);
  }

  // The SAME delivery `acpx prompt --no-wait` takes (`deliverPrompt` → `sendSession`), so the
  // first turn starts through the owner's ordinary turn path — context alarm, pending-cancel
  // handling (bf3a4533) and the message ledger included. Never a side path.
  const outcome = firstTurn
    ? await queueFirstTurn(created, firstTurn, "prompt", command, config, createdModel)
    : undefined;
  printNewSessionByFormat(created, globalFlags.format, outcome, requestedCwd);
}

/**
 * `sessions new`'s create, without its printing — shared with `sessions handover` (brick
 * f74abb05), which creates its successor through exactly this path (`--from <caller>`), so a
 * handover successor and a hand-run `sessions new --from` successor cannot drift apart.
 */
async function createSessionFromNewFlags(
  explicitAgentName: string | undefined,
  flags: SessionsNewFlags,
  command: Command,
  config: ResolvedAcpxConfig,
  /** acpx itself will queue a first message into the new session. */
  queuesFirstMessage?: boolean,
): Promise<{
  created: SessionRecord;
  agentName: string;
  globalFlags: GlobalFlags;
  requestedCwd?: string;
  /**
   * The `--model` this create WROTE (validated, resolved, composed) — `undefined` when validation
   * stood aside and the flag went to the record as typed. The create's first turn carries this and
   * never the raw flag (brick 370fb13b).
   */
  createdModel: string | undefined;
}> {
  const globalFlags = resolveGlobalFlags(command, config);
  validateExplicitCredentialFlags(globalFlags);
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  // Brick 06b01b6b — an unknown `--from` refuses here, before anything is created.
  const { from, parent, inherit, spawnedBySessionId } = await resolveNewSessionLineage(flags);
  // P3a §2 — the OS precedence, and the `--os` refusal, before anything is created.
  const osMetadata = withOsChoice(flags.metadata, newSessionOsInput(flags, from, inherit));
  const joining = seatToJoin(flags, from);
  if (flags.favorite === true && joining !== undefined) {
    throw new InvalidArgumentError(favoriteOnJoinMessage(joining));
  }
  const seatJoin = await seatJoinFor(joining, from, spawnedBySessionId);
  const { value: resolvedBrick, validated: resolvedBrickValidated } = await resolveBrickFlagValue(
    flags.brick,
  );
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const effectiveAgent = resolveNewSessionAgent({
    agent,
    explicitAgentName,
    globalFlags,
    inherit,
    from,
    fromRef: flags.from,
    resumeSession: flags.resumeSession,
    command,
    config,
  });
  // Both sides of this merge are kept. B0.2 renamed the two warnings when it moved
  // them off the agent-NAME gate onto the capability descriptor; WS-picker added
  // the catalogue-backed flag validation immediately after them. They are
  // independent and complementary — the warnings say "acpx cannot route this flag
  // to this harness at all", the validation says "this value is not in the
  // harness's catalogue".
  warnReasoningEffortNotRoutable(
    globalFlags,
    effectiveAgent.agentName,
    effortWillBeComposedIntoModelId(effectiveAgent.agentCommand, globalFlags.model),
  );
  warnOutputStyleNotSupported(globalFlags, effectiveAgent.agentName);
  // Catalogue-backed `--model` / `--reasoning-effort` validation (C5 §6's three
  // error shapes). Reads the CACHE only — a create is never blocked on a
  // third-party fetch — and stands aside entirely when the cache is cold.
  // It also returns the id to actually spawn with: the `source:` prefix resolved
  // away, and — for a harness whose DESCRIPTOR fuses depth into the id — the rung
  // composed in, so `--model chatgpt:gpt-5.6-sol` reaches codex as
  // `gpt-5.6-sol[medium]` instead of as a bare family it rejects. `undefined`
  // means "leave the flag exactly as written" (raw --agent, an unenumerated
  // harness, or a cold cache), which is why this is a substitution and not a
  // rewrite: composition can only ever reshape a row validation just admitted.
  const validatedModel = await validateSessionModelFlags({
    agentName: effectiveAgent.agentName,
    agentCommand: effectiveAgent.agentCommand,
    hasRawAgentOverride: globalFlags.agent !== undefined,
    model: globalFlags.model,
    reasoningEffort: globalFlags.reasoningEffort,
  });
  const spawnGlobalFlags =
    validatedModel === undefined ? globalFlags : { ...globalFlags, model: validatedModel };
  // The create gate (CONCEPTION f7587c86 §6.1 A2): after every validation — a usage error must
  // never read as "no capacity" — and BEFORE anything exists, so a refusal (exit 75) leaves no
  // record, no seat and no transient adapter. A live `--from` predecessor is a succession and is
  // never gated; that is also the `sessions handover` successor, which comes through here.
  // A SLEEPING create allocates nothing, so it takes no ticket (UMQ K7, G6).
  const recordOnly = isRecordOnlyCreate();
  const admission = await admitNewSessionCreate({
    flags,
    recordOnly,
    agentCommand: effectiveAgent.agentCommand,
    successorOf: from?.acpxRecordId,
  });
  await awaitAtriumForFirstMessage(recordOnly, queuesFirstMessage, globalFlags);
  // brick://7a2d5c60 — a cold or stale cache makes the validation above stand
  // aside, which is why it was a production no-op on a box nobody had run
  // `acpx models` on. This kicks a refresh off and RETURNS IMMEDIATELY (detached
  // child, `unref`ed, `void` return), so this create is unaffected and the NEXT
  // one validates. It must stay after validation and before the spawn: awaiting
  // it, here or anywhere, would trade a silent no-op for a latency regression on
  // every first create (C4 §7.1).
  if (flags.sleeping !== true && !recordOnly) {
    warmCatalogueInBackground();
  }
  const { createSession } = await loadSessionModule();

  const created = await createAdmitted(admission, () =>
    createSession({
      ...(recordOnly ? { recordOnly: {} } : {}),
      ...buildSessionStartOptions({
        agent: effectiveAgent,
        flags,
        globalFlags: spawnGlobalFlags,
        config,
        permissionMode,
        permissionPolicy,
        parent,
        spawnedBySessionId,
        inherit,
        from,
        resolvedBrick,
        resolvedBrickValidated,
        seatJoin,
        osMetadata,
      }),
    }),
  );
  await maybeStampBrickLink(created);
  return {
    created,
    agentName: effectiveAgent.agentName,
    globalFlags,
    requestedCwd: effectiveAgent.requestedCwd,
    createdModel: validatedModel,
  };
}

/**
 * brick f8214c18 — a create that will queue a first message waits for atrium after every validation
 * and the create gate (a full waiting line refuses at once), and BEFORE anything exists, so an atrium
 * that stays away leaves no record and no seat (exit 75).
 */
async function awaitAtriumForFirstMessage(
  recordOnly: boolean,
  queuesFirstMessage: boolean | undefined,
  globalFlags: GlobalFlags,
): Promise<void> {
  if (!recordOnly || !queuesFirstMessage) {
    return;
  }
  await waitForAtriumBeforeCreate({
    caller: resolveLedgerCaller(),
    jsonStrict: globalFlags.jsonStrict,
  });
}

/**
 * The create gate of `sessions new`. C1.3 — a record-only create (pod mode) is never refused for room;
 * only the waiting line refuses. A sleeping create allocates nothing and takes no ticket (UMQ K7).
 */
async function admitNewSessionCreate(params: {
  flags: SessionsNewFlags;
  recordOnly: boolean;
  agentCommand: string;
  successorOf: string | undefined;
}): Promise<AdmissionTicket | undefined> {
  if (params.recordOnly) {
    await admitRecordOnlyCreate({ successorOf: params.successorOf });
    return undefined;
  }
  if (params.flags.sleeping === true) {
    return undefined;
  }
  return await admitCreate({
    verb: params.flags.from === undefined ? "sessions new" : "sessions new --from",
    agentCommand: params.agentCommand,
    recordId: params.flags.recordId,
    successorOf: params.successorOf,
  });
}

/**
 * Runs an admitted create: on failure its reservation is released at once; on success it is bound
 * to the new record id, so the first turn's owner — whose lease names that id — is charged its
 * reservation while it ramps up (§5).
 */
async function createAdmitted(
  admission: AdmissionTicket | undefined,
  create: () => Promise<SessionRecord>,
): Promise<SessionRecord> {
  let created: SessionRecord;
  try {
    created = await create();
  } catch (error) {
    await admission?.release();
    throw error;
  }
  await admission?.bind(created.acpxRecordId);
  return created;
}

export async function handleSessionsCopy(
  explicitAgentName: string | undefined,
  flags: SessionsCopyFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  flags = await withForkCompaction(withCreatedByCall(flags));
  const replay = await createdByThisCall(flags);
  if (replay) {
    await printCopyReplay(replay, command, config, {
      withNotice: copyAnswerCarriesNotice(flags),
      compactPlanned: flags.compactAfterFirstTurn !== undefined,
    });
    return;
  }
  if (flags.sleeping === true && !isRecordOnlyCreate()) {
    await handleSleepingSessionsCopy(explicitAgentName, flags, command, config);
    return;
  }
  if (isRecordOnlyCreate() && firstMessageIsAtriums(flags)) {
    await handleAtriumQueuedRecordOnlyCopy(explicitAgentName, flags, command, config);
    return;
  }
  // C1.3 — in pod mode the same handler writes the record only (`runSessionCopy` → record-only) and
  // its first message (the fork notice, the prompt) goes into atrium's queue (`deliverHandoffPrompt`).
  await handleLiveSessionsCopy(explicitAgentName, flags, command, config);
}

/**
 * `--compact` / `--compact-file`, checked and read BEFORE anything is created. ⚠️ `--created-by-call` is NOT
 * refused: acpx's own pass-through client adds it to every copy an agent pod makes. atrium has taken that call's
 * prompt out of the arguments, so "a by-the-way without a prompt" is checked by the client there.
 */
async function withForkCompaction(flags: SessionsCopyFlags): Promise<SessionsCopyFlags> {
  const refusal = forkCompactFlagRefusal({
    compact: flags.compact !== undefined,
    compactFile: flags.compactFile !== undefined,
    sleeping: flags.sleeping === true,
    ephemeral: flags.ephemeral === true,
    prompt:
      flags.prompt !== undefined ||
      flags.promptFile !== undefined ||
      flags.createdByCall !== undefined,
  });
  if (refusal !== undefined) {
    throw new InvalidArgumentError(refusal);
  }
  if (flags.compact === undefined && flags.compactFile === undefined) {
    return flags;
  }
  const given = await readForkCompactText(flags);
  const textRefusal = forkCompactTextRefusal(given.text, given.label);
  if (textRefusal !== undefined) {
    throw new InvalidArgumentError(textRefusal);
  }
  return { ...flags, compactAfterFirstTurn: given.text.trim() };
}

/**
 * ⚠️ ON THE CONTROL POD NO FILE IS READ BY NAME (Identity, brick 7d6c0cca). An agent can send atrium's
 * `/api/acpx/call` by hand, so a path here is a path an AGENT chose, read with the control pod's rights; the text
 * would land in the fork's record, which every agent can read. acpx's own client never sends one: it reads the
 * file in the caller's pod. The PLACE decides, never a flag of the call, and the refusal comes before the path is
 * touched and does not name it, so it cannot tell whether a file is there. Held by `test/fork-compact-create.test.ts`.
 */
function refuseForkCompactFile(file: string, promptFile: string | undefined): void {
  if (file !== "-" && isRecordOnlyCreate()) {
    throw new InvalidArgumentError(
      "--compact-file reads no file by its path on the control pod. " +
        "Give the text itself: `--compact-file - < <file>`, or --compact <keep>",
    );
  }
  if (file.trim().length === 0) {
    throw new InvalidArgumentError("--compact-file must not be empty");
  }
  if (file === "-" && promptFile === "-") {
    throw new InvalidArgumentError("--prompt-file and --compact-file cannot both read stdin");
  }
}

async function readForkCompactText(
  flags: SessionsCopyFlags,
): Promise<{ text: string; label: string }> {
  const file = flags.compactFile;
  if (file === undefined) {
    return { text: flags.compact ?? "", label: "--compact" };
  }
  refuseForkCompactFile(file, flags.promptFile);
  const resolved = file === "-" ? "stdin" : path.resolve(process.cwd(), file);
  const label = `--compact-file ${file === "-" ? "- (stdin)" : JSON.stringify(resolved)}`;
  return { text: await readPromptFileSource(file, resolved, label), label };
}

/** Refused before anything exists: a harness that is not known to compact would only answer the text. */
function assertForkCompactable(source: SessionRecord): void {
  const harness = harnessIdForAgentCommand(source.agentCommand);
  const capabilities = harness === undefined ? undefined : resolveHarnessCapabilities(harness);
  if (capabilities?.supportsSessionCompact === true) {
    return;
  }
  throw new InvalidArgumentError(
    `--compact works only for a fork of a Claude session; ${source.acpxRecordId} runs ` +
      `${capabilities?.label ?? "an agent acpx does not know"}: ` +
      (capabilities?.sessionCompactReason ?? "acpx knows no compaction command for it"),
  );
}

async function handleLiveSessionsCopy(
  explicitAgentName: string | undefined,
  flags: SessionsCopyFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const handoffPrompt = (await resolveHandoffPrompt(flags))?.prompt;
  const { created, source, requestedCwd, copyModel } = await runSessionCopy(
    explicitAgentName,
    flags,
    command,
    config,
    false,
    // A plain fork's notice is a first message; a by-the-way has one only with a prompt.
    () => !flags.ephemeral || handoffPrompt !== undefined,
  );
  const { printCopiedSessionByFormat } = await loadOutputRenderModule();
  printCopiedSessionByFormat(
    created,
    source,
    resolveGlobalFlags(command, config).format,
    undefined,
    requestedCwd,
    undefined,
    undefined,
    flags.compactAfterFirstTurn !== undefined,
  );

  // #3 Fork notice: inject a divergence-handoff as turn 1 for every non-ephemeral
  // (plain) fork so the forked agent self-identifies and does not act as the source.
  // Byway (ephemeral) keeps its existing frontend handoff untouched.
  const forkNotice = !flags.ephemeral
    ? composeForkDivergenceNotice(created, source.acpxRecordId, source.seatId)
    : undefined;

  if (!forkNotice && !handoffPrompt) {
    return;
  }

  if (!forkNotice) {
    // Byway / ephemeral path: no notice, deliver handoffPrompt as-is (may include images).
    await deliverHandoffPrompt(created, handoffPrompt!, "prompt", command, config, copyModel);
    return;
  }

  // Plain fork path: combine notice + any CLI --prompt into a single text block
  // so the transcript stores one content string the frontend can peel by
  // FORK_NOTICE_MARKER. promptToDisplayText joins text blocks; image blocks are
  // ignored (fork handoffs via --prompt don't carry images).
  const handoffText = handoffPrompt ? promptToDisplayText(handoffPrompt) : "";
  const deliverText = forkNotice + (handoffText ? handoffText : "");
  await deliverHandoffPrompt(
    created,
    textPrompt(deliverText),
    "fork-notice",
    command,
    config,
    copyModel,
  );
}

/**
 * `sessions copy --from <template> --sleeping` (UMQ K7, CONCEPTION §6.1): the record only. The fork
 * happens at the first wake, so a template re-baked in between gives the newer content (Q9). The
 * fork notice a plain copy delivers as turn 1 is composed NOW and returned in the JSON for atrium
 * to queue as the session's first message.
 */
async function handleSleepingSessionsCopy(
  explicitAgentName: string | undefined,
  flags: SessionsCopyFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  refuseSleepingMisuse({
    "--prompt": flags.prompt !== undefined,
    "--prompt-file": flags.promptFile !== undefined,
    "--ephemeral": flags.ephemeral === true,
    "--at-index": flags.atIndex !== undefined,
    "--at-log-index": flags.atLogIndex !== undefined,
  });
  const { created, source, requestedCwd } = await runSessionCopy(
    explicitAgentName,
    flags,
    command,
    config,
    false,
  );
  const { printCopiedSessionByFormat } = await loadOutputRenderModule();
  printCopiedSessionByFormat(
    created,
    source,
    resolveGlobalFlags(command, config).format,
    undefined,
    requestedCwd,
    composeForkDivergenceNotice(created, source.acpxRecordId, source.seatId),
  );
}

/**
 * C1.3 — a pod-mode copy whose first message atrium queues (`--sleeping`, `--created-by-call`): the
 * record only, every form (full copy, cut, by-the-way), and the fork notice in the answer for atrium
 * to queue. A by-the-way carries no notice, as a live one does not.
 */
async function handleAtriumQueuedRecordOnlyCopy(
  explicitAgentName: string | undefined,
  flags: SessionsCopyFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  if (flags.sleeping === true && declaredAdmissionClass() !== "automation") {
    throw new InvalidArgumentError(SLEEPING_NEEDS_AUTOMATION_MESSAGE);
  }
  if (flags.prompt !== undefined || flags.promptFile !== undefined) {
    throw new InvalidArgumentError(
      "this create's first message is atrium's: --prompt/--prompt-file cannot be combined with --sleeping or --created-by-call",
    );
  }
  const { created, source, requestedCwd } = await runSessionCopy(
    explicitAgentName,
    flags,
    command,
    config,
    false,
  );
  const { printCopiedSessionByFormat } = await loadOutputRenderModule();
  printCopiedSessionByFormat(
    created,
    source,
    resolveGlobalFlags(command, config).format,
    undefined,
    requestedCwd,
    flags.ephemeral
      ? undefined
      : composeForkDivergenceNotice(created, source.acpxRecordId, source.seatId),
    undefined,
    flags.compactAfterFirstTurn !== undefined,
  );
}

/**
 * C6.2 for `sessions new`: true when this call's record already exists and was printed again. A
 * pass-through create carries no first message (atrium queues it), so `--prompt` is refused with it.
 */
async function answeredAsReplay(
  flags: SessionsNewFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<boolean> {
  const replay = await createdByThisCall(flags);
  if (replay && flags.fromTemplate !== undefined) {
    const template = await resolveSessionRecord(replay.forkedFromSessionId ?? flags.fromTemplate);
    await printCopyReplay(replay, command, config, {
      withNotice: false,
      templatePrompt: atriumsTemplatePrompt(flags, undefined, template),
    });
    return true;
  }
  if (replay) {
    await printNewSessionReplay(replay, flags, command, config);
    return true;
  }
  if (
    flags.createdByCall !== undefined &&
    (flags.promptTextGiven === true || flags.promptFile !== undefined)
  ) {
    throw new InvalidArgumentError(
      "--created-by-call cannot be combined with --prompt/--prompt-file: atrium queues the first message",
    );
  }
  return false;
}

/**
 * C6.2 replays print EXACTLY what the first answer printed (the same argv comes back): every field is
 * derived from the record and the SAME flags, by the same rules the create used — never from what
 * the record happens to carry (`--metadata byway=1` on a plain copy made the two differ; S2 tester,
 * N-A2-1). Test: `test/pod-create-plan.test.ts` → "byte for byte".
 */
async function printNewSessionReplay(
  record: SessionRecord,
  flags: SessionsNewFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const { printCreatedSessionBanner, printNewSessionByFormat } = await loadOutputRenderModule();
  printCreatedSessionBanner(
    record,
    record.agentName ?? record.agentCommand,
    globalFlags.format,
    globalFlags.jsonStrict,
  );
  printNewSessionByFormat(
    record,
    globalFlags.format,
    undefined,
    await newSessionRequestedCwd(flags, command, globalFlags),
  );
}

/** The `requestedCwd` the create reported — `resolveNewSessionAgent`'s rule, from the same flags. */
async function newSessionRequestedCwd(
  flags: SessionsNewFlags,
  command: Command,
  globalFlags: GlobalFlags,
): Promise<string | undefined> {
  if (flags.resumeSession !== undefined && cwdFlagIsExplicit(command)) {
    return undefined;
  }
  const from = flags.from === undefined ? undefined : await resolveSessionRecord(flags.from);
  return resolveCreateCwdFromFlags({
    command,
    cwdFlag: globalFlags.cwd,
    fallback: from?.cwd,
    jsonStrict: globalFlags.jsonStrict,
  }).requestedCwd;
}

/** Whether a copy's FIRST answer carried the fork notice — the handlers' own rule, from the flags. */
function copyAnswerCarriesNotice(flags: SessionsCopyFlags): boolean {
  if (!isRecordOnlyCreate()) {
    return flags.sleeping === true; // today's `--sleeping` copy returns it; a live copy delivers it
  }
  return firstMessageIsAtriums(flags) && flags.ephemeral !== true;
}

async function printCopyReplay(
  record: SessionRecord,
  command: Command,
  config: ResolvedAcpxConfig,
  answer: { withNotice: boolean; templatePrompt?: string; compactPlanned?: boolean },
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const source = await resolveSessionRecord(record.forkedFromSessionId ?? record.acpxRecordId);
  const { printCopiedSessionByFormat } = await loadOutputRenderModule();
  printCopiedSessionByFormat(
    record,
    source,
    globalFlags.format,
    undefined,
    resolveCopyDestinationCwd(command, globalFlags, source).requestedCwd,
    answer.withNotice
      ? composeForkDivergenceNotice(record, source.acpxRecordId, source.seatId)
      : undefined,
    answer.templatePrompt,
    answer.compactPlanned,
  );
}

/** A validated first turn, and where it was read from (`--prompt-file`'s resolved path,
 *  `"stdin"`, or absent for an inline `--prompt`). */
type HandoffPrompt = { prompt: PromptInput; source?: string };

/**
 * `--prompt <text>` / `--prompt-file <path>` (`-` = stdin), read and validated BEFORE the
 * caller creates anything — so every refusal here leaves no session behind. Shared by
 * `sessions copy` and `sessions new` (brick b40a9a5d), which must refuse identically.
 *
 * 🛑 A RELATIVE `--prompt-file` RESOLVES AGAINST THE CALLER'S WORKING DIRECTORY, NOT `--cwd`
 * (HoD ruling on TE F2). On these two verbs `--cwd` is where the NEW session lives, and the
 * canonical spawn line carries `--cwd <child worktree>` while the brief sits in the parent's
 * folder: resolving against `--cwd` silently sent a same-named file from the child's tree as
 * its first turn, rc 0. `acpx prompt -f` keeps `--cwd`, where it selects an existing session.
 * Test: "a relative --prompt-file resolves against the caller's directory, not --cwd".
 */
async function resolveHandoffPrompt(flags: {
  prompt?: string;
  promptFile?: string;
}): Promise<HandoffPrompt | undefined> {
  const hasPrompt = typeof flags.prompt === "string";
  const hasPromptFile = typeof flags.promptFile === "string";
  if (!hasPrompt && !hasPromptFile) {
    return undefined;
  }
  if (hasPrompt && hasPromptFile) {
    throw new InvalidArgumentError("Use only one of --prompt or --prompt-file");
  }
  if (hasPrompt) {
    // Here, not in a commander argParser: an argParser refusal exits 1 with a help dump and
    // no JSON error (TE F1). And a blank text must never fall through to reading stdin.
    if ((flags.prompt as string).trim().length === 0) {
      throw new InvalidArgumentError("--prompt must not be empty");
    }
    return { prompt: await readPrompt([flags.prompt as string], undefined, process.cwd()) };
  }
  return await readPromptFileOrRefuse(flags.promptFile as string);
}

// The file read names `--prompt-file` and the RESOLVED path in every refusal, so a caller sees
// where it looked: `readPrompt`'s own messages say `--file` and pass a raw ENOENT through.
async function readPromptFileOrRefuse(file: string): Promise<HandoffPrompt> {
  if (file.trim().length === 0) {
    throw new InvalidArgumentError("--prompt-file must not be empty");
  }
  const resolved = file === "-" ? "stdin" : path.resolve(process.cwd(), file);
  const label = `--prompt-file ${file === "-" ? "- (stdin)" : JSON.stringify(resolved)}`;
  const source = await readPromptFileSource(file, resolved, label);
  let prompt: PromptInput;
  try {
    prompt = mergePromptSourceWithText(source, "");
  } catch (error) {
    if (error instanceof PromptInputValidationError) {
      throw new InvalidArgumentError(`${label}: ${error.message}`);
    }
    throw error;
  }
  if (prompt.length === 0) {
    throw new InvalidArgumentError(`${label} is empty`);
  }
  return { prompt, source: resolved };
}

async function readPromptFileSource(
  file: string,
  resolved: string,
  label: string,
): Promise<string> {
  try {
    return file === "-" ? await readPromptInputFromStdin() : await fs.readFile(resolved, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error);
    throw new InvalidArgumentError(`${label} cannot be read (${code})`);
  }
}

// The ledger's `to` for a session this command just created and prompts directly.
function ledgerTargetOf(created: SessionRecord): { session: string; seat: string | null } {
  return { session: created.acpxRecordId, seat: created.seatId ?? null };
}

/**
 * brick 370fb13b — the flags a create's FIRST TURN is delivered with. The turn re-reads the raw
 * command line, so a `--model` the create validated and COMPOSED (pi: `openrouter/<id>`, brick
 * 9ced8148) would ride the first message as typed, and the owner — which applies a per-turn model
 * and refuses one the harness never advertised — would fail a turn on the very id the record
 * already holds. When the create resolved a model, the first turn carries THAT one (the same value
 * the record stores, so the owner's per-turn merge is a no-op); when validation stood aside
 * (`undefined`: raw `--agent`, a cold cache, an unenumerated harness) the flag was written as typed
 * and the first turn carries it as typed.
 */
function firstTurnGlobalFlags(
  created: SessionRecord,
  globalFlags: GlobalFlags,
  createdModel: string | undefined,
) {
  if (isCodexDefaultRequest(created.agentCommand, globalFlags.model)) {
    // `--model default` named no model, so the first turn carries none and takes the record's.
    return { ...globalFlags, model: undefined };
  }
  return createdModel === undefined ? globalFlags : { ...globalFlags, model: createdModel };
}

async function deliverHandoffPrompt(
  created: SessionRecord,
  prompt: PromptInput,
  kind: MessageLedgerKind,
  command: Command,
  config: ResolvedAcpxConfig,
  createdModel?: string,
): Promise<void> {
  const globalFlags = firstTurnGlobalFlags(
    created,
    resolveGlobalFlags(command, config),
    createdModel,
  );
  validateExplicitCredentialFlags(globalFlags);
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const outputPolicy = resolveRequestedOutputPolicy(globalFlags);
  if (isRecordOnlyCreate()) {
    // C1.3 — in pod mode the first message ALWAYS goes into atrium's queue, never to an owner the
    // create starts: there is no owner, and none may be started on the control pod.
    await postFirstMessageToAtrium(created, prompt, {
      command,
      globalFlags,
      permissionMode,
    });
    return;
  }
  // Initial sends belong in the sender transcript too. Use the ordinary agent-send
  // route so atrium owns its marker and receiver attribution (07799b69 regression).
  // Do not print a prompt result here: sessions new/copy owns the single create result.
  const routed = await maybeRouteAgentPrompt({
    record: created,
    addressedSeat: undefined,
    prompt,
    flags: { wait: false },
    globalFlags,
    permissionMode,
    permissionPolicy,
    outputPolicy,
    config,
    command,
  });
  if (routed.kind === "sent") {
    return;
  }
  if (routed.kind === "failed") {
    // Call-home mode never reaches a create's handoff (creates pass through), but a failure here must
    // not fall to the direct path below: report it as the first message not delivered.
    throw new AcpxOperationalError(
      `the handoff prompt for ${created.acpxRecordId} was not queued in atrium: ${routed.failure.lines[0]}`,
      { outputCode: "RUNTIME", detailCode: "ATRIUM_AWAY", origin: "cli" },
    );
  }
  const fallback = routed.kind === "direct" ? routed : undefined;
  await withDirectFallbackRefusal(fallback, created, () =>
    withMessageLedger(
      {
        kind,
        to: ledgerTargetOf(created),
        addressedAs: "session",
        prompt,
        messageId: fallback?.messageId,
      },
      (onSubmitAccepted) =>
        deliverPrompt({
          sessionId: created.acpxRecordId,
          prompt,
          // Copy/fork handoff is a spawn-style fire-and-return operation: the parent
          // gets the child's id/URL immediately while the copied session works async.
          waitForCompletion: false,
          globalFlags,
          permissionMode,
          permissionPolicy,
          outputPolicy,
          config,
          onSubmitAccepted,
          messageId: fallback?.messageId,
        }),
    ),
  );
  noteDeliveredDirectly(fallback, outputPolicy.format);
}

/**
 * C1.3 — a record-only create's first message (brief, fork notice) into atrium's queue
 * (`first-message.ts`). Never a direct fallback: a first message NOT queued leaves the record, and
 * the caller reports it as `promptQueued: false`.
 */
async function postFirstMessageToAtrium(
  created: SessionRecord,
  prompt: PromptInput,
  ctx: {
    command: Command;
    globalFlags: GlobalFlags;
    permissionMode: ReturnType<typeof resolvePermissionMode>;
  },
): Promise<void> {
  await queueFirstMessage({
    created,
    prompt,
    text: promptToDisplayText(prompt),
    caller: resolveLedgerCaller(),
    jsonStrict: ctx.globalFlags.jsonStrict,
    taskOptions: routedTaskOptions(ctx.command, ctx.globalFlags, ctx.permissionMode),
    ownerInputs: {
      sessionId: created.acpxRecordId,
      permissionMode: ctx.permissionMode,
      permissionModeExplicit: hasExplicitPermissionModeFlag(ctx.globalFlags),
      nonInteractivePermissions: ctx.globalFlags.nonInteractivePermissions,
      authPolicy: ctx.globalFlags.authPolicy,
      terminal: ctx.globalFlags.terminal,
    },
  });
}

// Shared core for `sessions copy`/`fork` and `sessions new --from-template`.
// `requireTemplate` gates the source to acpx-ui-marked templates; everything else
// (native deep-copy, agent-type lock, cwd/lineage handling, output) is identical.
async function runSessionCopy(
  explicitAgentName: string | undefined,
  flags: SessionsCopyFlags,
  command: Command,
  config: ResolvedAcpxConfig,
  requireTemplate: boolean,
  /** Whether acpx itself will queue a first message into the copy of this source. */
  queuesFirstMessage?: (source: SessionRecord) => boolean,
): Promise<{
  created: Awaited<ReturnType<SessionModule["createSession"]>>;
  source: SessionRecord;
  requestedCwd?: string;
  /**
   * brick c005f028 — the `--model` this copy WROTE (through the create's gate: composed on pi), or
   * `undefined` when none was given. The copy's first turn (fork notice, `--prompt`, a template's
   * first message) carries THIS, never the raw flag — the 370fb13b defect on the copy paths.
   */
  copyModel: string | undefined;
}> {
  const globalFlags = resolveGlobalFlags(command, config);
  validateExplicitCredentialFlags(globalFlags);
  const permissionMode = resolvePermissionMode(globalFlags, config.defaultPermissions);
  const permissionPolicy = await resolvePermissionPolicyFromFlags(globalFlags);
  const pathAgent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const recordOnly = isRecordOnlyCreate();
  const source = await loadCopySource(flags, requireTemplate, recordOnly);
  if (flags.compactAfterFirstTurn !== undefined) {
    assertForkCompactable(source);
  }
  // A sleeping copy forks at its first wake, always the whole template: no cut to resolve now.
  const { forkAtMessageIndex, forkAtLogIndex } =
    flags.sleeping === true && !recordOnly
      ? { forkAtMessageIndex: 0, forkAtLogIndex: undefined }
      : await resolveCopyCut(source, flags);
  assertCopyAgentLock({ explicitAgentName, globalFlags, pathAgent, source, config });
  const destination = resolveCopyDestinationCwd(command, globalFlags, source);
  refuseUncopyablePiSource(source, destination.cwd);
  // brick c005f028 — the copy's `--model` through the create's gate, keyed on the SOURCE's adapter
  // (a copy always runs it); refused here, before the admission and before anything exists.
  const copyFlags = await withSessionChangeModel(globalFlags, source.agentCommand);

  // GAP 1 — resolve the spawn parent the same way plain-`new` does (flag →
  // flag → ACPX_SESSION_URL env fallback). The copy/template/fork child then
  // carries BOTH its spawn-parent edge (parentSessionId/Url) AND its template
  // /fork origin (forkFromSessionId) — the "both edges" write. With no parent
  // context the `?.` guards omit both fields → byte-identical to today.
  const { caller, parent, spawnedBySessionId } = await resolveCopyLineage(flags);
  // brick fac2128a §4.2 — with no `-s` acpx INVENTS the name, so it marks it machine-made on the new
  // holder in the same create; the copy's agent then names the seat once its purpose is clear.
  const acpxDefaultName =
    flags.name === undefined ? normalizeName(await sourceDefaultForkName(source)) : undefined;
  // P3a §2 — resolved (and `--os` validated) before the admission and the create.
  const osMetadata = withOsChoice(
    withAcpxDefaultSeatName(
      copyMetadata(flags, source, forkAtMessageIndex, forkAtLogIndex, requireTemplate),
      acpxDefaultName,
      flags.ephemeral === true,
    ),
    copyOsInput(flags, source, caller, requireTemplate),
  );
  const { value: resolvedBrick, validated: resolvedBrickValidated } = await resolveBrickFlagValue(
    flags.brick,
  );
  // The create gate (§6.1 A2) — copy, fork, by-the-way and `--from-template` all come through
  // here; see `createSessionFromNewFlags` for why it sits after validation and before the create.
  const admission = await admitCopyCreate(flags, recordOnly, requireTemplate, source);
  await awaitAtriumForFirstMessage(recordOnly, queuesFirstMessage?.(source), globalFlags);

  const [{ createSession }, { printCreatedSessionBanner }] = await Promise.all([
    loadSessionModule(),
    loadOutputRenderModule(),
  ]);
  const created = await createAdmitted(admission, async () =>
    createSession({
      recordId: flags.recordId,
      agentCommand: source.agentCommand,
      agentName:
        source.agentName ?? resolveAgentNameFromCommand(source.agentCommand, config.agents),
      cwd: destination.cwd,
      seatName: flags.name ?? acpxDefaultName,
      // metadata.brick carry: precedence = --brick flag > spawn-parent brick (--parent-id / byway)
      // > none. A plain fork/copy carries NO brick by default (the 07-15 source.metadata.brick
      // fallback was reversed, brick://1113da9d) so it does not impersonate the source's brick.
      // brick b0968426 (C8.3, G2): the copy's principal is its MAKER's — `caller` — and never the SOURCE's;
      // `source` is deliberately not an argument of `withRecordedPrincipal`.
      metadata: withRecordedPrincipal(
        withInheritedBrick(
          applyBrickFlag(osMetadata, resolvedBrick),
          caller?.brick, // spawn-parent brick (byway via --parent-id) — KEEP; the CALLER's under --no-parent
          resolvedBrick === false,
        ),
        caller,
      ),
      // Brick `9984c510` — this path has no `explicitBrickFlag` (it exists only
      // for the `--seat` JOIN comparison, which fork/copy can never reach —
      // `refuseSeatJoinOnForkPath`), but it still MINTS a fresh seat
      // (`seatFieldsForCreate`'s unconditional-mint default), so the hinge at
      // `session-management.ts` still needs this signal independently.
      explicitBrickFlagValidated: resolvedBrickValidated,
      parentSessionId: parent?.acpxRecordId,
      parentSessionUrl: parent?.sessionUrl,
      parentSeatId: parent?.seatId,
      spawnedBySessionId,
      forkFromSessionId: source.acpxRecordId,
      forkAtMessageIndex: flags.atIndex,
      forkAtLogIndex: flags.atLogIndex,
      forkExpectEntry: flags.expectEntry,
      compactAfterFirstTurn: flags.compactAfterFirstTurn,
      ...copyCreateMode(flags, recordOnly),
      seatFavorite: flags.favorite,
      mcpServers: config.mcpServers,
      permissionMode,
      nonInteractivePermissions: globalFlags.nonInteractivePermissions,
      permissionPolicy,
      authCredentials: config.auth,
      authPolicy: globalFlags.authPolicy,
      terminal: globalFlags.terminal,
      timeoutMs: globalFlags.timeout,
      verbose: globalFlags.verbose,
      sessionOptions: copySessionOptionsWithOverride(source, copyFlags, {
        flags,
        requireTemplate,
      }),
      desiredConfigOptions: copyDesiredConfigOptionsWithOverride(source, copyFlags),
    }),
  );
  await maybeStampBrickLink(created);
  warnIfContextEndsEarly(created, forkAtLogIndex);
  const sourceType = agentTypeLabel(source.agentCommand, config);
  printCreatedSessionBanner(created, sourceType, globalFlags.format, globalFlags.jsonStrict);
  // The result line is the CALLER's: `sessions new --from-template` prints it only after the
  // first turn is queued, so it can carry `promptQueued`.
  return { created, source, requestedCwd: destination.requestedCwd, copyModel: copyFlags.model };
}

/** The copy's source, refused before anything exists when it cannot be copied (or cut). */
async function loadCopySource(
  flags: SessionsCopyFlags,
  requireTemplate: boolean,
  recordOnly: boolean,
): Promise<SessionRecord> {
  const source = await resolveSessionRecord(flags.from);
  const isCut = flags.atIndex !== undefined || flags.atLogIndex !== undefined;
  if (recordOnly && isCut && (source.acpx?.sleeping || source.acpSessionId === "")) {
    // C1.3 amendment A-15: named, before the generic "never run" refusal below.
    throw forkSourceSleepingError(source.acpxRecordId);
  }
  assertCopyableSource(source);
  if (requireTemplate) {
    assertTemplateSource(source);
  }
  return source;
}

/** The create gate of copy / fork / by-the-way / `--from-template` — see `admitNewSessionCreate`. */
async function admitCopyCreate(
  flags: SessionsCopyFlags,
  recordOnly: boolean,
  requireTemplate: boolean,
  source: SessionRecord,
): Promise<AdmissionTicket | undefined> {
  if (recordOnly) {
    await admitRecordOnlyCreate();
    return undefined;
  }
  if (flags.sleeping === true) {
    return undefined;
  }
  return await admitCreate({
    verb: requireTemplate ? "sessions new --from-template" : "sessions copy",
    agentCommand: source.agentCommand,
    recordId: flags.recordId,
  });
}

/** Today's `--sleeping` copy, or C1.3's record-only create (pod mode) with its by-the-way mark. */
function copyCreateMode(
  flags: SessionsCopyFlags,
  recordOnly: boolean,
): { sleeping?: true; recordOnly?: { byway: boolean } } {
  if (recordOnly) {
    return { recordOnly: { byway: flags.ephemeral === true } };
  }
  return flags.sleeping === true ? { sleeping: true } : {};
}

/**
 * brick 45917618 §5.5 — the Pi copy that cannot be made, refused BEFORE anything is created: a copy
 * into another cwd whose source JSONL is in no store acpx knows, so the staging has nothing to stage.
 * A source whose FOLDER is gone is copyable (CONCEPTION v1.5 D7): the staged copy's header names the
 * destination, so pi-acp never spawns in the old folder.
 */
function refuseUncopyablePiSource(source: SessionRecord, destinationCwd: string): void {
  if (
    acpAdapterKind(source.agentCommand) === "pi" &&
    path.resolve(source.cwd) !== path.resolve(destinationCwd) &&
    !locatePiSessionTranscript({ cwd: source.cwd, acpSessionId: source.acpSessionId })
  ) {
    throw new SourceTranscriptMissingError({
      sessionId: source.acpxRecordId,
      acpSessionId: source.acpSessionId,
      cwd: source.cwd,
    });
  }
}

// `noParent` (`sessions new --from-template --no-parent`, HoD ruling R1) records no parent
// edge; the caller is still resolved, because the copy's brick inherits from it as before and
// it becomes the copy's `spawnedBySessionId` provenance (brick 5eaf316c).
async function resolveCopyLineage(flags: SessionsCopyFlags): Promise<{
  caller: ResolvedParentSession | undefined;
  parent: ResolvedParentSession | undefined;
  spawnedBySessionId: string | undefined;
}> {
  const caller = await resolveAndValidateParentSessionId(flags);
  if (flags.noParent) {
    return { caller, parent: undefined, spawnedBySessionId: caller?.acpxRecordId };
  }
  return { caller, parent: caller, spawnedBySessionId: undefined };
}

function assertTemplateSource(source: SessionRecord): void {
  if (!isTemplateRecord(source)) {
    throw new Error(
      `Session ${source.acpxRecordId} is not a template; mark it as a template first ` +
        `(acpx-ui: "Save as template", or PATCH /api/sessions/:id/template) before instantiating`,
    );
  }
}

// `acpx <agent> sessions templates` — list the agent's saved templates. Templates
// are local, acpx-ui-owned records (closed sessions flagged template.enabled), so
// this reads the local store and filters; the agent adapter is never consulted.
export async function handleSessionsTemplates(
  explicitAgentName: string | undefined,
  _flags: SessionsListFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const [{ listSessionsForAgent }, { printSessionsByFormat }] = await Promise.all([
    loadSessionModule(),
    loadOutputRenderModule(),
  ]);
  const sessions = await listSessionsForAgent(agent.agentCommand, agent.agentName);
  printSessionsByFormat(
    visibleTemplateRecords(sessions.filter(isTemplateRecord)),
    globalFlags.format,
  );
}

// Mark a session as a template: terminate any live owner first so the template is a
// clean, closed record (no agent left attached to a "closed template"). closeSession
// kills the queue owner/process group and persists closed:true via the privileged
// path; it is idempotent (no owner = success). Re-resolve afterwards to pick up the
// persisted close, then stamp the marker. Idempotent re-enable preserves the original
// creation stamp / source id.
// Resolve the template's auto_prompt on a mark (--enable). Set when --auto-prompt is
// present (incl. "" → clear); preserve the existing value when the flag is absent,
// mirroring the created_at ?? idempotent-preserve idiom so a plain re-enable keeps
// the stored prompt.
function resolveMarkAutoPrompt(
  flags: SessionsTemplateFlags,
  record: SessionRecord,
): string | undefined {
  if (flags.autoPrompt !== undefined) {
    return flags.autoPrompt || undefined;
  }
  return record.template?.auto_prompt;
}

// The block a mark writes, rebuilt from named fields: whatever is not listed here is GONE after the
// first re-mark (the field-by-field leg every new template field must be added to).
function rebuiltTemplateBlock(
  record: SessionRecord,
  flags: SessionsTemplateFlags,
): NonNullable<SessionRecord["template"]> {
  const existing = record.template ?? {};
  return {
    enabled: true,
    created_at: existing.created_at ?? isoNow(),
    source_session_id: existing.source_session_id ?? record.acpSessionId,
    auto_prompt: resolveMarkAutoPrompt(flags, record),
    // Carry existing slug/version forward (like created_at/source above) so an
    // idempotent re-enable is detected by persistTemplateMark and does NOT bump
    // the version. persistTemplateMark fills/overrides these next.
    slug: existing.slug,
    version: existing.version,
    // The actors travel like slug/version; persistTemplateMark decides who they name.
    created_actor: existing.created_actor,
    updated_actor: existing.updated_actor,
  };
}

async function markSessionAsTemplate(
  sessionId: string,
  flags: SessionsTemplateFlags,
  taskContext: CloserTaskContext,
): Promise<{
  record: SessionRecord;
  reap: ReapReport;
  ownerStopped: boolean;
  lateTasks: LiveBackgroundTask[];
}> {
  const initial = await resolveSessionRecord(sessionId);
  const { closeSession } = await loadSessionModule();
  // Default drain here too — see the note at the soft-close site above. v3.1: unforced ⇒ checked.
  const closed = await closeSession(initial.acpxRecordId, {
    taskContext,
    checkBackgroundTasks: flags.killBackgroundTasks !== true,
  });
  const record = await resolveSessionRecord(sessionId);
  record.template = rebuiltTemplateBlock(record, flags);
  record.closed = true;
  record.closedAt = record.closedAt ?? isoNow();
  return {
    record,
    reap: closed.reap,
    ownerStopped: closed.ownerStopped,
    lateTasks: closed.lateTasks,
  };
}

// Retract the template marker SOFTLY (K10): the block keeps its slug, version and actors and only
// `enabled` turns false, so `--enable` brings the same version back. Leaves closed/closedAt as-is
// (disabling does not reopen a session). Idempotent on a non-template record.
async function unmarkSessionTemplate(sessionId: string): Promise<SessionRecord> {
  const record = await resolveSessionRecord(sessionId);
  softRetract(record, templateActorFromEnv());
  return record;
}

// `acpx <agent> sessions template <id> --enable|--disable` — mark/unmark a session
// as a reusable template. A template is a local record carrying `template.enabled`
// plus `closed` (acpx-ui parity). The verb writes the local store directly via the
// PRIVILEGED lifecycle writer (`writeSessionRecordWithLifecycle`): a plain
// `writeSessionRecord` read-preserves `template`/`closed` (FW-16) and would silently
// revert the change. This verb thus joins `closeSession` as a second authorized
// writer of those lifecycle fields. Addressed by id (like `recover`/`owner-status`),
// not cwd+name.
export async function handleSessionsTemplate(
  _explicitAgentName: string | undefined,
  sessionId: string,
  flags: SessionsTemplateFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  if (flags.enable === true && flags.disable === true) {
    throw new InvalidArgumentError("--enable and --disable are mutually exclusive");
  }
  // Default action when neither flag is passed = enable (the verb's job is to make
  // a template).
  const enable = flags.disable !== true;
  if (!enable) {
    const record = await unmarkSessionTemplate(sessionId);
    // PRIVILEGED write — see the function doc-comment. Never use plain
    // writeSessionRecord here; it would read-preserve the on-disk template/closed
    // and drop the clear.
    await writeSessionRecordWithLifecycle(record);
    await printTemplateResult(record, enable, globalFlags.format);
    return;
  }

  // brick ad6ba1c2 (Contract C3) — marking a template CLOSES the session: the same gate, before
  // anything is touched.
  const gateRecord = await resolveSessionRecord(sessionId);
  // A-16 (R3-1): marking a template CLOSES the session (`closed`, `closed_at`, pid, `template`), so in
  // local mode a lease naming a pod not proven gone refuses it first — `pod_starting … phase=turnover`
  // (exit 75), before the background-task gate's socket probe and before any write. `--disable` only
  // retracts the marker (a `record`-class write) and is not guarded.
  await refuseWakeWhilePodNotGone(gateRecord.acpxRecordId);
  // --owner and the fixed-owner rule are settled BEFORE the close: a refusal must leave the session open.
  const ownerId = await resolveMarkOwner(flags, gateRecord.template?.slug);
  const { refusal, gate, answer } = await evaluateBackgroundTaskGate({
    record: gateRecord,
    killBackgroundTasks: flags.killBackgroundTasks,
    explicitAgentName: _explicitAgentName,
    verb: "template",
    retryArgs: templateRetryArgs(flags),
  });
  if (refusal) {
    emitLiveBackgroundTasksRefusal(refusal, globalFlags.format);
    return;
  }
  const marked = await closeOrRefuseLate(
    globalFlags.format,
    {
      record: gateRecord,
      explicitAgentName: _explicitAgentName,
      verb: "template",
      retryArgs: templateRetryArgs(flags),
    },
    () => markSessionAsTemplate(sessionId, flags, gateTaskContext(answer, gateRecord.acpSessionId)),
  );
  if (!marked) {
    // v3.1: refused inside the drain — the close did not happen, so NO template marker is written.
    return;
  }
  const { record, reap, ownerStopped, lateTasks } = marked;
  // Assigns slug (default slugify(name), overridable via --slug) + version =
  // max+1 for the slug group, under the index lock (E6), then PRIVILEGED-writes.
  await persistTemplateMark(record, {
    slug: flags.slug,
    owner: ownerId,
    actor: templateActorFromEnv(),
  });
  await printTemplateResult(
    record,
    enable,
    globalFlags.format,
    backgroundTasksJson(gate, reap, ownerStopped, lateTasks),
  );
  reportBackgroundTaskOutcome(record.acpxRecordId, gate, reap, globalFlags.format, lateTasks);
  warnUncheckedBackgroundTasks(record.acpxRecordId, answer);
}

function templateResultHumanLine(
  record: SessionRecord,
  enable: boolean,
  agentName: string | undefined,
): string {
  if (!enable) {
    return "disabled";
  }
  const autoPromptNote = record.template?.auto_prompt ? " (auto-prompt set)" : "";
  const slugNote =
    agentName !== undefined ? ` [${agentName} v${record.template?.version ?? "?"}]` : "";
  return `enabled (closed)${slugNote}${autoPromptNote}`;
}

async function printTemplateResult(
  record: SessionRecord,
  enable: boolean,
  format: OutputFormat,
  backgroundTasks?: BackgroundTasksJson,
): Promise<void> {
  const agentName = await templateAgentName(record.template?.slug);
  const result = {
    action: enable ? ("template_enabled" as const) : ("template_disabled" as const),
    acpxRecordId: record.acpxRecordId,
    template: enable,
    closed: record.closed === true,
    ...templateBlockResultFields(record.template, agentName),
    ...backgroundTasksField(backgroundTasks),
  };
  if (!emitJsonResult(format, result)) {
    process.stdout.write(
      `template ${record.acpxRecordId}: ${templateResultHumanLine(record, enable, agentName)}\n`,
    );
  }
}

function userContentToText(content: SessionUserContent): string {
  if ("Text" in content) {
    return content.Text;
  }
  if ("Mention" in content) {
    return content.Mention.content;
  }
  if ("Image" in content) {
    return content.Image.source || "[image]";
  }
  if ("Audio" in content) {
    return `[audio] ${content.Audio.mime_type || "audio"}`;
  }
  return "";
}

function agentContentToText(content: SessionAgentContent): string {
  if ("Text" in content) {
    return content.Text;
  }
  if ("Thinking" in content) {
    return content.Thinking.text;
  }
  if ("RedactedThinking" in content) {
    return "[redacted_thinking]";
  }
  if ("ToolUse" in content) {
    return `[tool:${content.ToolUse.name}]`;
  }
  return "";
}

function conversationHistoryEntries(record: SessionRecord): Array<{
  role: "user" | "assistant";
  timestamp: string;
  textPreview: string;
}> {
  const entries: Array<{ role: "user" | "assistant"; timestamp: string; textPreview: string }> = [];

  for (const message of record.messages) {
    if (message === "Resume") {
      continue;
    }

    if ("User" in message) {
      const text = message.User.content
        .map((entry) => userContentToText(entry))
        .join(" ")
        .trim();
      if (!text) {
        continue;
      }
      entries.push({ role: "user", timestamp: record.updated_at, textPreview: text });
      continue;
    }

    if ("Agent" in message) {
      const text = message.Agent.content
        .map((entry) => agentContentToText(entry))
        .join(" ")
        .trim();
      if (!text) {
        continue;
      }
      entries.push({ role: "assistant", timestamp: record.updated_at, textPreview: text });
    }
  }

  return entries;
}

function printSessionDetailsByFormat(record: SessionRecord, format: OutputFormat): void {
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(record)}\n`);
    return;
  }
  if (format === "quiet") {
    process.stdout.write(`${record.acpxRecordId}\n`);
    return;
  }
  for (const line of sessionDetailsLines(record)) {
    process.stdout.write(`${line}\n`);
  }
}

function sessionDetailsLines(record: SessionRecord): string[] {
  return [
    `id: ${record.acpxRecordId}`,
    ...sessionSeatLines(record),
    `sessionId: ${record.acpSessionId}`,
    `agentSessionId: ${displayValue(record.agentSessionId)}`,
    `agent: ${record.agentCommand}`,
    `cwd: ${record.cwd}`,
    `created: ${record.createdAt}`,
    `lastActivity: ${record.lastUsedAt}`,
    `lastPrompt: ${displayValue(record.lastPromptAt)}`,
    `closed: ${record.closed ? "yes" : "no"}`,
    `closedAt: ${displayValue(record.closedAt)}`,
    `pid: ${displayValue(record.pid)}`,
    `agentStartedAt: ${displayValue(record.agentStartedAt)}`,
    `lastExitCode: ${displayValue(record.lastAgentExitCode)}`,
    `lastExitSignal: ${displayValue(record.lastAgentExitSignal)}`,
    `lastExitAt: ${displayValue(record.lastAgentExitAt)}`,
    `disconnectReason: ${displayValue(record.lastAgentDisconnectReason)}`,
    `historyEntries: ${conversationHistoryEntries(record).length}`,
  ];
}

// Hole #4 — the seat this session holds, its holder state, and its parent's seat, beside the
// session lines (the JSON form already carries `seatId`/`holderOrdinal`/`parentSeatId`).
function sessionSeatLines(record: SessionRecord): string[] {
  const base = record.seatId ? resolveAcpxUiBaseUrl(process.env) : undefined;
  return [
    `seat: ${displayValue(record.seatId)}`,
    ...(base ? [`seatUrl: ${base}/?seat=${record.seatId}`] : []),
    `holder: ${holderLine(record)}`,
    `parentSession: ${displayValue(record.parentSessionId)}`,
    `parentSeat: ${displayValue(record.parentSeatId)}`,
    `spawnedBy: ${displayValue(record.spawnedBySessionId)}`,
  ];
}

function holderLine(record: SessionRecord): string {
  if (!record.seatId) {
    return "-";
  }
  const ordinal = record.holderOrdinal === undefined ? "" : `#${record.holderOrdinal} `;
  return `${ordinal}(${record.holderActive === true ? "active" : "not active"})`;
}

function displayValue(value: string | number | boolean | null | undefined): string {
  return value == null ? "-" : String(value);
}

function printSessionHistoryByFormat(
  record: SessionRecord,
  limit: number,
  format: OutputFormat,
): void {
  const history = conversationHistoryEntries(record);
  const visible = limit === 0 ? history : history.slice(Math.max(0, history.length - limit));

  if (format === "json") {
    process.stdout.write(
      `${JSON.stringify({
        id: record.acpxRecordId,
        sessionId: record.acpSessionId,
        limit,
        count: visible.length,
        entries: visible,
      })}\n`,
    );
    return;
  }

  if (format === "quiet") {
    for (const entry of visible) {
      process.stdout.write(`${entry.textPreview}\n`);
    }
    return;
  }

  process.stdout.write(
    `session: ${record.acpxRecordId} (${visible.length}/${history.length} shown)\n`,
  );
  if (visible.length === 0) {
    process.stdout.write("No history\n");
    return;
  }

  for (const entry of visible) {
    process.stdout.write(`${entry.timestamp}\t${entry.role}\t${entry.textPreview}\n`);
  }
}

export async function handleSessionsShow(
  explicitAgentName: string | undefined,
  sessionName: string | undefined,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const selector = resolveSessionTargetSelector({ flags, command, positionalName: sessionName });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);

  printSessionDetailsByFormat(record, globalFlags.format);
}

export async function handleSessionsHistory(
  explicitAgentName: string | undefined,
  sessionName: string | undefined,
  flags: SessionsHistoryFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const selector = resolveSessionTargetSelector({ flags, command, positionalName: sessionName });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);

  printSessionHistoryByFormat(record, flags.limit, globalFlags.format);
}

export async function handleSessionsExport(
  explicitAgentName: string | undefined,
  sessionName: string | undefined,
  flags: SessionsExportFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const selector = resolveSessionTargetSelector({ flags, command, positionalName: sessionName });
  const explicitSessionId = (await resolveExplicitSessionRecord(selector))?.acpxRecordId;
  if (explicitSessionId === undefined) {
    throw new NoSessionError(noSessionIdMessage(agent.agentName, config));
  }

  await exportSession({ sessionId: explicitSessionId }, flags.output);

  if (
    emitJsonResult(globalFlags.format, {
      action: "session_exported",
      output: flags.output,
    })
  ) {
    return;
  }

  if (globalFlags.format === "quiet") {
    process.stdout.write(`${flags.output}\n`);
    return;
  }

  process.stdout.write(`exported session to ${flags.output}\n`);
}

export async function handleSessionsImport(
  explicitAgentName: string | undefined,
  archivePath: string,
  flags: SessionsImportFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const newCwd = flags.destinationCwd
    ? path.resolve(globalFlags.cwd, flags.destinationCwd)
    : undefined;
  // §5.3: the import-local `--cwd` is inert under the session root, announced like the global one.
  const { requestedCwd } = resolveCreateCwd({
    explicitRequest: newCwd,
    fallback: globalFlags.cwd,
    jsonStrict: globalFlags.jsonStrict,
    flagLabel: "sessions import --cwd",
  });
  // C6.2 — an import is a create (C1.3 "resume of an existing conversation"): the same at-most-once
  // rules as every create verb — fresh, replay (answered with the record this call made), collision.
  // R2-F4: the archive is a FILE-valued argument — the request is its bytes, not its path.
  const fileDigests =
    flags.createdByCall === undefined ? undefined : await fileArgumentDigests([archivePath]);
  flags = withCreatedByCall(flags, fileDigests);
  const replay = await createdByThisCall(flags, fileDigests);
  if (replay) {
    printImportResult(
      globalFlags.format,
      { record_id: replay.acpxRecordId, cwd: replay.cwd },
      requestedCwd,
    );
    return;
  }
  // brick d1d9710c: the importer (the calling session, as for `sessions new`/`copy`) is the principal.
  const importer = await resolveAndValidateParentSessionId({});
  const result = await importSession(archivePath, {
    newCwd,
    expectedAgentName: globalFlags.agent ? undefined : agent.agentName,
    expectedAgentCommand: agent.agentCommand,
    recordId: flags.recordId,
    metadata: flags.metadata,
    ...(importer ? { principalCreator: importer } : {}),
  });
  printImportResult(globalFlags.format, result, requestedCwd);
}

function printImportResult(
  format: OutputFormat,
  result: { record_id: string; cwd: string },
  requestedCwd: string | undefined,
): void {
  if (
    emitJsonResult(format, {
      action: "session_imported",
      record_id: result.record_id,
      cwd: result.cwd,
      ...(requestedCwd === undefined ? {} : { requestedCwd }),
    })
  ) {
    return;
  }

  if (format === "quiet") {
    process.stdout.write(`${result.record_id}\n`);
    return;
  }

  process.stdout.write(`imported session ${result.record_id} at ${result.cwd}\n`);
}

// `acpx <agent> sessions templates rollback <slug> [--delete]` — retract the
// current latest version of a slug. Default soft-retract (reversible); --delete
// hard-removes. The slug is resolved GLOBALLY (D2), so the agent prefix is just
// the CLI convention — the op spans the whole store.
export async function handleSessionsTemplatesRollback(
  slug: string,
  flags: { delete?: boolean },
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  let result: TemplateRollbackResult;
  try {
    result = await rollbackTemplateSlug(await resolveRollbackKey(slug), { delete: flags.delete });
  } catch (error) {
    // ⚠️ THIS TYPE ONLY — see the same catch in handleSessionsPrune. Before this
    // there was no try/catch here at all, so a manifest-write failure reached
    // the operator as a raw stack trace.
    if (error instanceof DeletionManifestWriteError) {
      printTemplateRollbackAuditFailure(slug, error, globalFlags.format);
      process.exitCode = EXIT_CODES.ERROR;
      return;
    }
    throw error;
  }
  printTemplateRollbackResult(result, globalFlags.format);
}

/**
 * ⚠️ THE TOKEN RULE DOES NOT REACH THIS VERB. That rule is `prune`'s
 * (brick://dd4cb0e8 §3.3), and manufacturing one here would put the word "prune"
 * in front of an operator who is not running prune. What DOES carry over is the
 * reason those strings are pinned at all: an operator pastes and retries
 * whatever an error suggests, so this text is a control surface. It is asserted
 * line-anchored by T-S4.
 *
 * ⚠️ DO NOT ADD "or re-run without --delete" AS THE DISK-FULL REMEDY. It is the
 * natural-looking suggestion and it is WRONG: the soft-retract path calls
 * `writeSessionRecordWithLifecycle`, which is itself a write and fails on the
 * same full disk. Naming it would be a refusal teaching a remedy that does not
 * work — the exact defect the `session_open` advice two functions away exists to
 * fix. T-S4 asserts the substring `without --delete` is ABSENT; M-S3 adds it.
 *
 * Line 1 states the state of the world TWICE, and they are genuinely different
 * facts: `rollbackTemplateSlug` runs find → retract → find-new-latest under ONE
 * lock hold, so an operator seeing a mid-verb failure must learn both that no
 * files were deleted AND that the slug registration did not move either.
 */
function printTemplateRollbackAuditFailure(
  slug: string,
  error: DeletionManifestWriteError,
  format: OutputFormat,
): void {
  const cause = describeManifestFailure(error.cause);
  // ⚠️ Same shared, errno-branching remedy as the prune refusal. This string used
  // to hard-code "Free space on that filesystem" for EVERY failure — the
  // identical defect measured on the prune path, and the third appearance of "a
  // refusal teaching a remedy that does not work" in this lane. The trailing
  // clause stays: nothing partial happened, so there IS nothing to undo first,
  // and that remains true whatever the errno was.
  const remedy = `${manifestFailureRemedy(error.cause, error.manifestPath, "the rollback")} The slug is untouched, so nothing needs undoing first.`;
  if (
    emitJsonResult(format, {
      action: "template_rollback_failed",
      reason: "audit_write_failed",
      slug,
      manifestPath: error.manifestPath,
      cause,
      remedy,
    })
  ) {
    return;
  }
  process.stderr.write(
    `acpx sessions templates rollback: could not record this deletion — nothing was deleted, and template '${slug}' is unchanged.\n` +
      `rollback --delete writes one line to ${error.manifestPath} before it removes\n` +
      `anything, so a deletion that cannot be recorded does not happen.\n` +
      `  cause: ${cause}\n` +
      `${remedy}\n`,
  );
}

function formatRollbackTarget(target: {
  acpxRecordId: string;
  version: number | undefined;
}): string {
  return `${target.acpxRecordId} (version ${target.version ?? "?"})`;
}

function printTemplateRollbackResult(result: TemplateRollbackResult, format: OutputFormat): void {
  if (emitJsonResult(format, { action: "template_rollback", ...result })) {
    return;
  }
  if (result.outcome === "noop" || !result.retracted) {
    process.stdout.write(`template ${result.slug}: no enabled version to roll back\n`);
    return;
  }
  const verb = result.outcome === "delete" ? "deleted" : "retracted";
  const tail = result.newLatest
    ? `; new latest ${formatRollbackTarget(result.newLatest)}`
    : "; slug now empty";
  process.stdout.write(
    `template ${result.slug}: ${verb} ${formatRollbackTarget(result.retracted)}${tail}\n`,
  );
}

// `acpx <agent> sessions templates migrate-slugs [--dry-run]` — idempotent
// backfill of slug+version on existing templates (global, D2).
export async function handleSessionsTemplatesMigrateSlugs(
  flags: { dryRun?: boolean },
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const result = await migrateTemplateSlugs({ dryRun: flags.dryRun });
  printMigrateSlugsResult(result, globalFlags.format);
}

function printMigrateSlugsResult(result: MigrateSlugsResult, format: OutputFormat): void {
  if (emitJsonResult(format, { action: "template_slugs_migrated", ...result })) {
    return;
  }
  if (format === "quiet") {
    process.stdout.write(`${result.assigned}\n`);
    return;
  }
  const prefix = result.dryRun ? "would assign" : "assigned";
  process.stdout.write(
    `${prefix} ${result.assigned} template slugs (scanned ${result.scanned}, skipped ${result.skipped}, slug-less ${result.degenerate}, failed ${result.failed})\n`,
  );
  for (const assignment of result.assignments) {
    process.stdout.write(
      `  ${assignment.acpxRecordId} → ${assignment.slug} v${assignment.version}\n`,
    );
  }
}

/** Thrown from `onBeforeDelete` to abort a prune between record loading and the
 *  first unlink. It carries the refusal so the handler can render it — the throw
 *  is what makes the all-or-nothing id contract (§3.4) enforceable at all: by the
 *  time `pruneSessions` returns, the deletion has already happened. */
class PruneAborted extends Error {
  constructor(readonly refusal: PruneRefusal) {
    super("prune aborted before deleting anything");
    this.name = "PruneAborted";
  }
}

/**
 * `sessions prune` is the CLI's only destructive BULK verb, and until this guard
 * it was the only destructive verb that did not make you name its target: bare
 * `prune` selected every closed session on the box for the agent. On 2026-07-24 a
 * lane meaning to delete the 4 sessions it had just created destroyed 7 and never
 * learned which 3 others died (brick://dd4cb0e8, RCA brick://29eaff14).
 *
 * The scope REQUIREMENT lives here, at the CLI, while the scope FILTERS live in
 * the core. That split is deliberate and load-bearing: "you must state what you
 * mean" is an affordance about how intent is expressed, whereas a programmatic
 * caller writing `pruneSessions({agentCommand})` has already stated box-wide
 * scope unambiguously in code. Keeping it here is also why every existing core
 * prune test stays green unmodified.
 */
export async function handleSessionsPrune(
  explicitAgentName: string | undefined,
  ids: string[],
  flags: SessionsPruneFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(explicitAgentName, globalFlags, config);
  const [session, render] = await Promise.all([loadSessionModule(), loadOutputRenderModule()]);
  const identity = { agentCommand: agent.agentCommand, agentName: agent.agentName };

  const refusal = await resolvePruneRefusal(session, ids, flags, agent);
  if (refusal) {
    render.printPruneRefusalByFormat(refusal.refusal, globalFlags.format);
    process.exitCode = refusal.code;
    return;
  }

  const scope = buildPruneScope(ids, flags, agent.cwd);

  let result: Awaited<ReturnType<typeof session.pruneSessions>>;
  try {
    result = await session.pruneSessions({
      ...identity,
      before: flags.before,
      olderThanMs: flags.olderThan != null ? flags.olderThan * 24 * 60 * 60 * 1000 : undefined,
      // ⚠️ `!== false`, NEVER `=== true`. An ABSENT flag must mean "delete the
      // history", not "strand it". The default flipped here at the CLI rather
      // than in the core deliberately: `PruneOptions.includeHistory` keeps its
      // exact meaning, so every existing core test stays green unmodified and a
      // programmatic caller is unaffected — and "what should the verb's user get
      // by default" is a policy question, which is the CLI's to answer.
      //
      // ⚠️ THIS READ AND THE `--no-include-history`-FIRST DECLARATION ORDER
      // (command-registration.ts) ARE **REDUNDANT, NOT COMPLEMENTARY**. The
      // conception (§4.2.1) called them "belt and braces, both required"; that
      // is FALSE, and the correction is measured. Mutating each alone against
      // the whole behavioural suite:
      //
      //   swap the two .option() calls -> 0 behavioural reds
      //   `!== false` -> `=== true`    -> 0 reds
      //   BOTH mutated together        -> 6 reds (T-F1 and others)
      //
      // Correct order makes a bare invocation parse to `true`, so even
      // `=== true` deletes; a swapped order parses to `undefined`, so
      // `undefined !== false` still deletes. Only BOTH wrong gives
      // `undefined === true` -> false -> SILENT STRANDING of every stream.
      //
      // So changing this line alone will NOT red anything. That is not
      // permission to change it: it is correct only while the declaration order
      // is, and vice versa. Removing both is unguarded by any behavioural test.
      // The declaration order is pinned at the parse layer by "rider 2: a bare
      // prune parses includeHistory as true, not undefined".
      //
      // The flag that LOOKS conservative is the one that strands: without it a
      // prune deleted ~17% of a session's bytes and permanently orphaned the
      // other 82%, because prune selects off the record index and the record is
      // gone. Measured on devbox: 1,355 record-less ids own 2,157 stream files,
      // 3.65 GB, that nothing can ever reclaim.
      includeHistory: flags.includeHistory !== false,
      auditScope: scope,
      includeTemplates: flags.includeTemplates,
      dryRun: flags.dryRun,
      sessionIds: scope.sessionIds,
      cwd: scope.cwd,
      onBeforeDelete: (plan) => {
        // The contract check runs here, not after pruneSessions returns, because
        // by then the files are gone. It also catches what the index-based
        // pre-resolution above cannot see: an id whose record file is missing,
        // whose record is a protected blueprint, or which the age filter
        // excluded — each of those leaves the id absent from plan.records.
        const unmatched = ids.find(
          (id) => !plan.records.some((record) => matchesPruneSessionId(record, id)),
        );
        if (unmatched != null) {
          throw new PruneAborted({
            reason: "session_not_found",
            agentName: agent.agentName,
            sessionId: unmatched,
          });
        }
        // Suppressed on a dry run — `[DRY RUN] Would prune N sessions` already
        // leads there. The CONTRACT check above is not suppressed: a preview that
        // does not fail where the real run fails is worse than no preview.
        if (!plan.dryRun) {
          render.printPrunePlan(
            {
              count: plan.records.length,
              agentName: agent.agentName,
              scope,
              strandedStreamFiles: plan.strandedStreamFiles,
              strandedStreamBytes: plan.strandedStreamBytes,
              includeHistory: flags.includeHistory !== false,
            },
            globalFlags.format,
          );
        }
      },
    });
  } catch (error) {
    if (error instanceof PruneAborted) {
      render.printPruneRefusalByFormat(error.refusal, globalFlags.format);
      process.exitCode = EXIT_CODES.ERROR;
      return;
    }
    // ⚠️ THIS TYPE ONLY, and everything else is re-thrown. A bare `catch` here
    // would swallow an unrelated failure on a destructive path and tell the
    // operator to free disk space when the real fault was something else —
    // reporting a failure as something it is not. Same discipline as
    // PruneAborted above.
    //
    // ⚠️ NOT TEST-COVERED, and this comment used to claim it was ("M-S5 injects
    // a different error at the same seam and asserts it is re-thrown"). NO SUCH
    // TEST EXISTS. It was written, MEASURED TO BE VACUOUS, and removed rather
    // than kept as decoration — the reasoning is recorded at length in
    // test/deletion-manifest.test.ts. Inside this `try` the only reachable
    // throws today are `PruneAborted` (handled above) and
    // `DeletionManifestWriteError`; every other failure is swallowed further
    // down, so no injection reaches this branch to tell a typed catch from a
    // bare one. The narrow catch is DEFENCE IN DEPTH against a future throw,
    // not a tested property. Do not read it as covered.
    if (error instanceof DeletionManifestWriteError) {
      render.printPruneRefusalByFormat(
        {
          reason: "audit_write_failed",
          agentName: agent.agentName,
          manifestPath: error.manifestPath,
          cause: describeManifestFailure(error.cause),
          remedy: manifestFailureRemedy(error.cause, error.manifestPath, "prune"),
        },
        globalFlags.format,
      );
      // ERROR (1), not USAGE (2): a runtime failure, not a malformed command —
      // the same family as session_not_found.
      process.exitCode = EXIT_CODES.ERROR;
      return;
    }
    throw error;
  }

  render.printPruneResultByFormat(result, globalFlags.format, scope);
}

/**
 * `--older-than` / `--before` COUNT AS A SCOPE. They are an affirmative
 * statement of what to delete and they are the only documented usage of this
 * verb, so refusing them would break the one legitimate documented workflow for
 * zero safety gain — the incident involved no age filter. They are a weak scope
 * (on a real box `--older-than 30` still selects thousands), which is what the
 * pre-flight line exists to surface.
 */
function isPruneScopeStated(ids: string[], flags: SessionsPruneFlags): boolean {
  return (
    ids.length > 0 ||
    flags.cwd === true ||
    flags.wholeBox === true ||
    flags.olderThan != null ||
    flags.before != null
  );
}

function buildPruneScope(
  ids: string[],
  flags: SessionsPruneFlags,
  invocationCwd: string,
): PruneScope {
  return {
    ...(flags.wholeBox === true ? { wholeBox: true } : {}),
    ...(ids.length > 0 ? { sessionIds: ids } : {}),
    ...(flags.cwd === true ? { cwd: invocationCwd } : {}),
    ...(flags.olderThan != null ? { olderThanDays: flags.olderThan } : {}),
    ...(flags.before ? { before: flags.before.toISOString() } : {}),
  };
}

/** Every refusal that can be decided BEFORE `pruneSessions` is reached, i.e.
 *  before a single record is loaded or a single file unlinked. Returns undefined
 *  to let the prune proceed. */
async function resolvePruneRefusal(
  session: SessionModule,
  ids: string[],
  flags: SessionsPruneFlags,
  agent: { agentCommand: string; agentName: string; cwd: string },
): Promise<{ refusal: PruneRefusal; code: number } | undefined> {
  const identity = { agentCommand: agent.agentCommand, agentName: agent.agentName };

  if (flags.wholeBox === true && (ids.length > 0 || flags.cwd === true)) {
    return {
      refusal: { reason: "scope_conflict", agentName: agent.agentName },
      code: EXIT_CODES.USAGE,
    };
  }

  // --dry-run is deliberately exempt from the scope requirement: it deletes
  // nothing, so gating it buys no safety, it IS the discovery affordance
  // ("what is out there?"), and exempting it means every documented
  // "--dry-run first" workflow keeps working verbatim.
  if (!isPruneScopeStated(ids, flags) && flags.dryRun !== true) {
    const counts = await session.countPruneCandidates({ ...identity, cwd: agent.cwd });
    return {
      refusal: {
        reason: "scope_required",
        agentName: agent.agentName,
        cwd: agent.cwd,
        closedCandidates: counts.total,
        closedCandidatesInCwd: counts.inCwd,
      },
      code: EXIT_CODES.USAGE,
    };
  }

  const unresolvable = await findUnresolvableId(session, ids, identity, agent.agentName);
  return unresolvable ? { refusal: unresolvable, code: EXIT_CODES.ERROR } : undefined;
}

/** Index-based pre-resolution. Its whole reason for existing is the distinction
 *  the prunable-record set cannot draw: "no such session" vs "it is still open,
 *  close it first". Runs before pruneSessions, so nothing is loaded or deleted. */
async function findUnresolvableId(
  session: SessionModule,
  ids: string[],
  identity: { agentCommand: string; agentName: string },
  agentName: string,
): Promise<PruneRefusal | undefined> {
  if (ids.length === 0) {
    return undefined;
  }
  const resolutions = await session.resolvePruneSessionIds(ids, identity);
  for (const resolution of resolutions) {
    if (resolution.closedMatches.length > 1) {
      return {
        reason: "session_ambiguous",
        agentName,
        sessionId: resolution.id,
        matches: resolution.closedMatches,
      };
    }
    if (resolution.closedMatches.length === 0) {
      return resolution.openMatches > 0
        ? { reason: "session_open", agentName, sessionId: resolution.id }
        : { reason: "session_not_found", agentName, sessionId: resolution.id };
    }
  }
  return undefined;
}

// brick://16712ece — revive a CLOSED session from the CLI. Takes a session id
// (the same id `prompt -s` accepts), so like `recover` the agent prefix is
// incidental: reopening is purely id-scoped. Idempotent — reopening an already
// open session exits 0 with `reopened:false`.
//
// ⚠️ NOT the same verb as `sessions recover`, and the confusion is the whole
// reason this exists: `recover` un-wedges a live-but-stuck queue OWNER and
// leaves `closed` exactly as it found it (rc=0, `state:"no_owner"` on a closed
// session, still closed). Reopening is a LIFECYCLE change, not a process one.
export async function handleSessionsReopen(
  _explicitAgentName: string | undefined,
  sessionId: string,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const [{ reopenSession }, { printReopenedSessionByFormat }] = await Promise.all([
    loadSessionModule(),
    loadOutputRenderModule(),
  ]);

  const result = await reopenSession(sessionId);
  printReopenedSessionByFormat(result.record, result.reopened, globalFlags.format);
}

// Force-restart (un-wedge) a session's queue owner. Takes a session id (the same
// id `prompt -s` accepts: acpx record id, ACP session id, or unique suffix). The
// agent prefix is incidental — recovery is purely id-scoped. Exit 0 once the owner
// pid is confirmed gone (including the idempotent "already gone" case); a non-zero
// exit only when a live owner genuinely survived the kill.
export async function handleSessionsRecover(
  _explicitAgentName: string | undefined,
  sessionId: string,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const { recoverSession } = await loadSessionModule();

  const result = await recoverSession(sessionId);

  // brick ad6ba1c2 §5.2 C — the wire `reap` (Contract C2 shape), and a survivor is never silent.
  if (!emitJsonResult(globalFlags.format, { ...result, reap: publicReap(result.reap) })) {
    process.stdout.write(`recover ${result.sessionId}: ${recoverSummary(result)}\n`);
  }
  warnReapSurvivors(result.sessionId, result.reap);

  // brick ae547131 §8.2 — THE EXIT CODE IS THE CONTRACT WITH acpx-ui: it re-drives on exit 0. So
  // every live owner this did NOT stop exits non-zero — including one it deliberately did not
  // signal (another pid namespace, or an unprovable identity). The old "already gone; cleared stale
  // lease", exit 0, for a foreign owner was the split-brain path.
  if (result.killSkipped) {
    throw new AcpxOperationalError(
      `Did not recover session ${result.sessionId}: queue owner pid ${result.pid} was not signalled ` +
        `(${result.skipReason ?? "identity-unverified"}${result.ownerHost ? `, host ${result.ownerHost}` : ""}); ` +
        `its lease is untouched`,
      {
        detailCode:
          result.skipReason === "foreign-owner"
            ? "QUEUE_OWNER_FOREIGN"
            : "QUEUE_OWNER_IDENTITY_UNVERIFIED",
        origin: "queue",
        retryable: true,
      },
    );
  }
  if (result.alive !== false) {
    throw new Error(
      `Failed to recover session ${result.sessionId}: queue owner pid ${result.pid} is still alive after kill`,
    );
  }
}

function recoverReapClause(reap: ReapReport): string {
  if (!reap.measured) {
    return `; background task processes not verified (${reap.skipped ?? "not measured"})`;
  }
  return reap.taskProcesses > 0
    ? `; ended ${reap.taskProcesses} background task process(es), ${reap.survivors} survived`
    : "";
}

function recoverSummary(result: QueueOwnerRecoveryResult): string {
  const target = result.pid != null ? `owner pid ${result.pid}` : "owner";
  if (!result.ownerFound) {
    return "no queue owner found (already gone)";
  }
  if (result.killSkipped) {
    return `NOT signalled ${target} (${result.skipReason ?? "identity-unverified"}); lease left in place`;
  }
  if (result.killed) {
    return `killed ${target} and its process group${recoverReapClause(result.reap)}`;
  }
  return result.alive !== false
    ? `FAILED to kill ${target} (still alive)`
    : `${target} already gone; cleared stale lease`;
}

// Read-only owner-state probe so acpx-ui/heartbeat callers can consume the CLI
// source of truth without duplicating lease-key hashing or PID semantics.
export async function handleSessionsOwnerStatus(
  sessionId: string | undefined,
  flags: SessionsOwnerStatusFlags,
): Promise<void> {
  const {
    readAllSessionOwnerStatuses,
    readDescendantSessionOwnerStatuses,
    readSessionOwnerStatus,
  } = await loadSessionModule();
  const hasDescendantScope = flags.descendantsOf !== undefined;
  if (flags.all === true) {
    if (sessionId || hasDescendantScope) {
      throw new InvalidArgumentError(
        "owner-status accepts exactly one of <id>, --all, or --descendants-of",
      );
    }
    const batch = await readAllSessionOwnerStatuses();
    process.stdout.write(`${JSON.stringify(batch)}\n`);
    return;
  }

  if (hasDescendantScope) {
    if (sessionId) {
      throw new InvalidArgumentError(
        "owner-status accepts exactly one of <id>, --all, or --descendants-of",
      );
    }
    const batch = await readDescendantSessionOwnerStatuses(flags.descendantsOf as string);
    process.stdout.write(`${JSON.stringify(batch)}\n`);
    return;
  }

  if (!sessionId) {
    throw new InvalidArgumentError("owner-status requires <id>, --all, or --descendants-of <id>");
  }

  const status = await readSessionOwnerStatus(sessionId);
  process.stdout.write(`${JSON.stringify(status)}\n`);
}

export type SessionsSetParentFlags = {
  sessionId?: string;
  childrenOf?: string;
  parentSessionUrl?: string;
  parentId?: string;
  parentSeat?: string;
  /** `--no-parent` → `false`: CLEAR the one target session's parent (brick b40a9a5d). */
  parent?: boolean;
  dryRun?: boolean;
};

const SET_PARENT_EXIT_CODES: Record<SetParentRefusalCode | "USAGE", number> = {
  USAGE: EXIT_CODES.USAGE,
  SESSION_NOT_FOUND: EXIT_CODES.NO_SESSION,
  PARENT_NOT_FOUND: EXIT_CODES.USAGE,
  PARENT_SELF: EXIT_CODES.USAGE,
  PARENT_CYCLE: EXIT_CODES.USAGE,
  SUBAGENT_PARENT_IMMUTABLE: EXIT_CODES.USAGE,
  BYWAY_PARENT_IMMUTABLE: EXIT_CODES.USAGE,
  PARENT_DETACH_UNSUPPORTED: EXIT_CODES.USAGE,
  // An archived record is not a usage mistake — it is a real record in a state
  // that must not be resurrected hot. ERROR, matching the write guard it comes from.
  SESSION_ARCHIVED: EXIT_CODES.ERROR,
};

function emitSetParentRefusal(
  code: SetParentRefusalCode | "USAGE",
  message: string,
  format: OutputFormat,
): void {
  if (!emitJsonResult(format, { ok: false, code, error: message })) {
    if (format !== "quiet") {
      process.stderr.write(`set-parent: ${code}: ${message}\n`);
    }
  }
  process.exitCode = SET_PARENT_EXIT_CODES[code];
}

function shortSessionId(sessionId: string): string {
  return sessionId.slice(0, 8);
}

function setParentMovedLine(entry: SetParentResult["moved"][number]): string {
  const was = entry.previousParentSessionId
    ? `   was: ${shortSessionId(entry.previousParentSessionId)}`
    : "   was: (root)";
  // The `[fork edge → spawn]` annotation IS decision 1 rendered. It is the one
  // behaviour a user can be surprised by — an explicitly set parent overriding a
  // derived fork edge — so the run SHOWS it happening rather than leaving it to
  // `--help`, which nobody reads at the moment they do the thing.
  const forkNote = entry.wasForkEdge ? "   [fork edge → spawn]" : "";
  // A healed child is NOT an ordinary move and must not read as one: its two stores
  // disagreed and this run rewrote both. Saying so on the line is the difference
  // between an operator seeing an interrupted re-parent finished and an operator
  // seeing nothing at all, which is the whole of F4.
  const healed = entry.healedStoreDivergence
    ? `   [healed split store: record=${shortOrNone(entry.healedStoreDivergence.recordParentSessionId)} index=${shortOrNone(entry.healedStoreDivergence.indexParentSessionId)}]`
    : "";
  return `  ${shortSessionId(entry.acpxRecordId)}${was}${forkNote}${healed}`;
}

function printSetParentResult(result: SetParentResult, format: OutputFormat): void {
  if (emitJsonResult(format, result)) {
    return;
  }
  if (format === "quiet") {
    return;
  }
  if (result.dryRun) {
    process.stdout.write("DRY RUN — no changes written.\n");
  }
  process.stdout.write(`${setParentHeadline(result)}\n`);
  for (const entry of result.moved) {
    process.stdout.write(`${setParentMovedLine(entry)}\n`);
  }
  // ⚠️ THE FOOTNOTE IS PRINTED WHERE THE HINT IS, NOT ONLY IN `--help`. The
  // `[fork edge → spawn]` label is this CLI's hand-written copy of a rule that
  // lives in acpx-ui, and it has been MEASURED WRONG (a byway carrying a fork
  // source reports not-a-fork while the edge genuinely is one). Whoever reads that
  // label is mid-handover — exactly the moment they are least able to second-guess
  // it — so the caveat travels with it rather than waiting in help text nobody
  // opens then.
  if (result.moved.some((entry) => entry.wasForkEdge)) {
    process.stdout.write(
      "Note: [fork edge → spawn] is an advisory label and can be wrong (e.g. on a byway). The move itself is not affected; ask acpx-ui for the real edge.\n",
    );
  }
  printSetParentSkippedAndWarnings(result);
}

function setParentHeadline(result: SetParentResult): string {
  if (result.parent === null) {
    const verb = result.dryRun ? "Would clear" : "Cleared";
    return `${verb} the parent of ${result.moved.length} session(s) — top-level`;
  }
  const verb = result.dryRun ? "Would re-parent" : "Re-parented";
  return `${verb} ${result.moved.length} session(s) onto  ${shortSessionId(result.parent.acpxRecordId)}`;
}

function shortOrNone(sessionId: string | undefined): string {
  return sessionId ? shortSessionId(sessionId) : "none";
}

function printSetParentSkippedAndWarnings(result: SetParentResult): void {
  if (result.diverged.length > 0) {
    process.stdout.write(`Diverged ${result.diverged.length} — NOT moved:\n`);
    for (const entry of result.diverged) {
      process.stdout.write(
        `  ${shortSessionId(entry.acpxRecordId)}   record=${shortOrNone(entry.recordParentSessionId)} index=${shortOrNone(entry.indexParentSessionId)} — ${entry.reason}\n`,
      );
    }
  }
  if (result.skipped.length > 0) {
    process.stdout.write(`Skipped ${result.skipped.length}:\n`);
    for (const entry of result.skipped) {
      process.stdout.write(`  ${shortSessionId(entry.acpxRecordId)}   ${entry.reason}\n`);
    }
  }
  for (const warning of result.warnings) {
    process.stderr.write(`Warning: ${warning}\n`);
  }
}

/**
 * Detach detection, and it runs BEFORE the "exactly one" check on purpose:
 * `--parent-id ''` must refuse BY NAME (`PARENT_DETACH_UNSUPPORTED`) rather than
 * arrive as "neither flag given" (USAGE) or, worse, silently no-op. An EMPTY parent
 * flag is not a clear — `--no-parent` is (brick b40a9a5d), and the refusal names it.
 *
 * (Brick c99f9994 decision 5 kept clearing out of scope because acpx-ui's `relations`
 * table never deleted an edge. acpx-ui 085c8dd6 (on its `master`, deployed on devbox as
 * of 2026-10-08) deletes the row of a session whose family link disappeared — for a link
 * that acpx-ui process itself synced; one cleared while acpx-ui was down keeps its stale
 * `relations.db` row (brick b40a9a5d).)
 */
function setParentDetachAttempted(flags: SessionsSetParentFlags): boolean {
  return (
    (flags.parentId !== undefined && flags.parentId.trim() === "") ||
    (flags.parentSessionUrl !== undefined && flags.parentSessionUrl.trim() === "") ||
    (flags.parentSeat !== undefined && flags.parentSeat.trim() === "")
  );
}

function resolveSetParentTarget(flags: SessionsSetParentFlags): SetParentTarget | string {
  const hasSessionId = (flags.sessionId ?? "").trim() !== "";
  const hasChildrenOf = (flags.childrenOf ?? "").trim() !== "";
  if (hasSessionId && hasChildrenOf) {
    return "--session-id and --children-of are mutually exclusive";
  }
  if (hasSessionId) {
    return { kind: "session", sessionId: (flags.sessionId as string).trim() };
  }
  if (hasChildrenOf) {
    return { kind: "children-of", parentSessionId: (flags.childrenOf as string).trim() };
  }
  return "set-parent requires exactly one of --session-id <id> or --children-of <id>";
}

/**
 * `acpx sessions set-parent` — change which session is recorded as the parent, for
 * one session or for every open direct child of a session (the handover form).
 *
 * ⚠️ BOTH parent flags given is a USAGE ERROR here, deliberately UNLIKE the spawn
 * path, where `--parent-session-url` quietly wins. There that precedence exists to
 * resolve an env/flag mix; here both are explicit and disagreeing about who the new
 * parent is can only be a mistake.
 */
/**
 * `acpx sessions activate <seat> <successor>` — the succession write (§2.7).
 *
 * The output is part of the contract, not decoration, and carries three things the
 * caller cannot get anywhere else:
 *
 * 1. 🛑 **THE RETIREMENT DUTY (D7), with the exact command.** Retirement is NOT a
 *    close: the retired holder keeps `closed: false` so its old address still resolves
 *    and a sender can be WARNED rather than getting a bare closed error. That makes
 *    "retired but open" transitional — and nothing else in the system will ever close
 *    it. Daniel: *"whoever is doing the handover … should be aware that it's his duty
 *    to close the old session."* An automatic close is deliberately NOT built: it would
 *    terminate the caller's own process tree mid-verb when the handover party IS the
 *    predecessor.
 * 2. **THE DIVERGENCE LINE (D10)**, when the flip overwrote a mirror that disagreed
 *    with the seat. One structured line per event, to stderr so it cannot be swallowed
 *    by a stdout consumer. **Nothing accumulates** — no counter, no total, no field.
 * 3. **THE ACTIVATION NOTICE (D6)** — the successor's orientation text, printed for the
 *    handover party to deliver. It is NOT injected as a turn: a lifecycle verb must not
 *    enqueue work into another session as a side effect, and D6 is explicit that the
 *    work-content handover is the handover party's own deliberately written prompt.
 */
/**
 * The D10 divergence line — **STDERR, and deliberately not only a JSON field.**
 *
 * A caller running `--format json` reads stdout; a diagnostic that lives only inside the
 * payload is one a scripted caller never sees. And this is the signal that distinguishes
 * "the flip repaired a real disagreement" from an ordinary succession, so it has to be
 * greppable: someone will eventually want to count these across a fleet.
 *
 * 🛑 ONE LINE PER EVENT, AND NOTHING ACCUMULATES — no counter, no running total, no
 * field on the seat. The count of seats currently divergent is derived on demand.
 */
function seatDivergenceLine(divergence: {
  seatId: string;
  predecessorId: string;
  overwrittenHolderActive: boolean | undefined;
}): string {
  return (
    `acpx seat-mirror-divergence: seat=${divergence.seatId} ` +
    `predecessor=${divergence.predecessorId} ` +
    `overwrote holder_active=${String(divergence.overwrittenHolderActive)} ` +
    `(the seat named this holder active while its own mirror did not; the seat wins). ` +
    `Repaired by this flip — not a count, and nothing is accumulated.`
  );
}

/**
 * 🛑 **THE STREAM LEG IS NOT OPTIONAL FOR THIS LINE — IT IS THE CONTRACT.** Cluster A
 * requirement 3 says the divergence line goes to the verb's output **and the session stream**
 * *"so it is on the record"*, and requirement 3 as amended stores **nothing**: no counter, no
 * field, no total. So this line IS the entire durable trace of a two-source divergence, and
 * for a while it was stderr-only (the test-engineer's F8) — meaning the design's forensic
 * story, *"history is reconstructed from the stream lines"*, rested on lines that were never
 * written anywhere durable. A terminal line lives as long as one operator's scrollback.
 *
 * ON THE SUCCESSOR'S STREAM. The predecessor is the subject of the divergence and was
 * considered: rejected because it is being RETIRED in this same verb, so its stream is the
 * one nobody opens again — a durable-by-letter, invisible-in-practice home. The successor is
 * the session that carries the seat forward, and the line names the predecessor in its text,
 * so the forensic link survives the choice.
 */
async function emitSeatDivergenceLine(
  successorId: string,
  divergence:
    | { seatId: string; predecessorId: string; overwrittenHolderActive: boolean | undefined }
    | undefined,
): Promise<void> {
  if (!divergence) {
    return;
  }
  const line = seatDivergenceLine(divergence);
  let successor: SessionRecord;
  try {
    successor = await resolveSessionRecord(successorId);
  } catch (error) {
    // The record this very flip just wrote cannot be read back. Do NOT lose the line: the
    // terminal leg still fires, and the reason the durable leg is missing is STATED — an
    // operator who sees the divergence but not why it is absent from the record would
    // reasonably assume it is there.
    process.stderr.write(
      `${line}\n[acpx] …and it is NOT on the record: session ${successorId} could not be ` +
        `read back to append it (${error instanceof Error ? error.message : String(error)}).\n`,
    );
    return;
  }
  await reportOperatorDiagnostic(successor, line);
}

function activationHeadline(kind: "activated" | "resumed" | "already-active"): string {
  if (kind === "already-active") {
    return "Already active";
  }
  return kind === "resumed" ? "Resumed an interrupted activation" : "Activated";
}

/**
 * What the activator is told about the successor's notice. `suppressed` and `not-resent`
 * both print the notice as before, WITHOUT the not-delivered line: the operator asked for
 * the first (`--no-notify`), and on the second nothing was written, so nothing is lost.
 */
type NoticeOutcome =
  | { kind: "delivered"; deliveryId?: string; held?: true }
  | { kind: "failed"; reason: string }
  | { kind: "suppressed" }
  | { kind: "not-resent" };

async function deliverOrSkipNotice(
  result: { kind: "activated" | "resumed" | "already-active"; successorId: string; notice: string },
  notify: boolean,
): Promise<NoticeOutcome> {
  if (!notify) {
    return { kind: "suppressed" };
  }
  if (result.kind === "already-active") {
    return { kind: "not-resent" };
  }
  const { deliverActivationNotice } = await import("./session/notice-delivery.js");
  const delivery = await deliverActivationNotice({
    successorId: result.successorId,
    notice: result.notice,
  });
  if (delivery.delivered) {
    return {
      kind: "delivered",
      deliveryId: delivery.deliveryId,
      ...(delivery.held ? { held: true as const } : {}),
    };
  }
  return { kind: "failed", reason: delivery.reason };
}

function noticeDeliveryJson(outcome: NoticeOutcome): Record<string, unknown> {
  if (outcome.kind === "delivered") {
    return {
      delivered: true,
      ...(outcome.deliveryId ? { deliveryId: outcome.deliveryId } : {}),
      ...(outcome.held ? { held: true } : {}),
    };
  }
  if (outcome.kind === "failed") {
    return { delivered: false, reason: outcome.reason };
  }
  return {
    delivered: false,
    reason:
      outcome.kind === "suppressed"
        ? "suppressed by --no-notify"
        : "already active: nothing was written, notice not re-sent",
  };
}

/**
 * The text output. 🛑 THE RETIREMENT DUTY IS PART OF THE CONTRACT, NOT A COURTESY —
 * nothing in the system will ever close the retired holder, so if these lines stop
 * appearing, "retired but open" silently becomes a resting state instead of a
 * transitional one.
 */
function printActivationText(
  result: {
    kind: "activated" | "resumed" | "already-active";
    successorId: string;
    ordinal: number;
    seatId: string;
    predecessorId: string | null;
    notice: string;
  },
  noticeOutcome: NoticeOutcome,
  predecessorClosed: boolean,
): void {
  process.stdout.write(
    `${activationHeadline(result.kind)}: ${result.successorId} is holder #${result.ordinal} ` +
      `of seat ${result.seatId}\n`,
  );
  if (result.predecessorId && predecessorClosed) {
    process.stdout.write(`Retired (already closed): ${result.predecessorId}\n`);
  } else if (result.predecessorId) {
    process.stdout.write(
      `Retired (NOT closed): ${result.predecessorId}\n` +
        `🛑 YOUR DUTY — close it yourself; nothing else will:\n` +
        `     acpx sessions close --session-id ${result.predecessorId}\n` +
        // brick 9d34a178 — run from inside that session, the close waits for its turn to end.
        `   From inside ${result.predecessorId}: it closes when your turn ends — write your final ` +
        `reply after it; that reply is kept.\n`,
    );
  }
  // c85c42bf (HOD-R46 (b), AC6 "one command and no follow-up"): the notice is DELIVERED to
  // the successor as its next turn, so a successor no longer learns it holds the seat only if
  // the activator remembers to paste it. This revises the earlier "printed for the handover
  // party to DELIVER, not injected as a turn" ruling for the NOTICE only — D6 still holds that
  // the work-content handover is the handover party's own deliberately written prompt, and
  // the notice carries no work. A failed delivery is never silent: the notice is printed and
  // the line below says to paste it.
  if (noticeOutcome.kind === "delivered") {
    process.stdout.write(`\n${noticeDeliveredText(result.successorId, noticeOutcome)}\n`);
    return;
  }
  process.stdout.write(`\n--- notice for the successor ---\n${result.notice}`);
  if (noticeOutcome.kind === "failed") {
    process.stdout.write(noticeNotDeliveredText(noticeOutcome));
  }
}

/**
 * The notice reached atrium's queue. Held (UMQ §7.3): atrium stored it and delivers it when the
 * successor can be woken — the activator has nothing more to do.
 */
export function noticeDeliveredText(
  successorId: string,
  outcome: { deliveryId?: string; held?: true },
): string {
  const delivery = outcome.deliveryId ? ` (delivery ${outcome.deliveryId})` : "";
  return outcome.held
    ? `notice queued for room for ${successorId}${delivery} — delivered when the successor can be woken`
    : `notice delivered to ${successorId}${delivery}`;
}

export function noticeNotDeliveredText(outcome: { reason: string }): string {
  return `notice NOT delivered — paste it to the successor (${outcome.reason})\n`;
}

/** Whether the record is closed — a record that cannot be read counts as open, so the duty line stays. */
async function isRecordClosed(recordId: string | null): Promise<boolean> {
  if (!recordId) {
    return false;
  }
  try {
    return (await resolveSessionRecord(recordId)).closed === true;
  } catch {
    return false;
  }
}

export async function handleSessionsActivate(
  seatRef: string,
  successorRef: string,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  // `optsWithGlobals()` picks up this verb's own `--format` as well as the global one,
  // so this is the same resolution every other session verb uses.
  const { format } = resolveGlobalFlags(command, config);
  const notify = command.opts<{ notify?: boolean }>().notify !== false;
  const { activateSeatHolder, SeatActivationRefusalError } =
    await import("./session/seat-activate.js");
  try {
    const result = await activateSeatHolder(seatRef, successorRef);
    // AWAITED: the durable leg is a record write, and a floating promise here would let the
    // process exit before the line reaches the stream — which is the failure mode F8 found,
    // reintroduced by a missing `await` instead of a missing implementation.
    await emitSeatDivergenceLine(result.successorId, result.divergence);
    // AFTER the activation write (and its divergence line): a delivery failure must never be
    // able to undo or mask a succession that already landed — it only changes what is printed.
    const noticeOutcome = await deliverOrSkipNotice(result, notify);
    if (
      !emitJsonResult(format, {
        ok: true,
        seatId: result.seatId,
        predecessorId: result.predecessorId,
        successorId: result.successorId,
        holderOrdinal: result.ordinal,
        outcome: result.kind,
        mirrorDivergence: result.divergence ?? null,
        activationNotice: result.notice,
        activationNoticeDelivery: noticeDeliveryJson(noticeOutcome),
      }) &&
      format !== "quiet"
    ) {
      printActivationText(result, noticeOutcome, await isRecordClosed(result.predecessorId));
    }
  } catch (error) {
    if (error instanceof SeatActivationRefusalError) {
      if (!emitJsonResult(format, { ok: false, code: error.code, error: error.message })) {
        if (format !== "quiet") {
          process.stderr.write(`activate: ${error.code}: ${error.message}\n`);
        }
      }
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

/**
 * `acpx sessions handover --brief <file>` — brick f74abb05 (Daniel, 7f61daf9 DECISION.md item F).
 *
 * Composed from the two verbs it replaces, never a second implementation of either:
 *   1. the brief is checked first — a missing, unreadable or empty brief creates nothing;
 *   2. `sessions new --from <caller>` creates the successor IN THE CALLER'S SEAT with its exact
 *      settings — and, being a succession, never takes the caller's ACPX_SESSION_URL as its
 *      parent (the top-level trap, closed in `resolveParentForNew`);
 *   3. `sessions activate` makes it the seat's holder;
 *   4. ONE turn is delivered: the activation notice, then the standard handover prompt.
 * Never a fork (no transcript is copied) and never a close of the caller (its own duty, printed).
 */
export async function handleSessionsHandover(
  explicitAgentName: string | undefined,
  flags: { brief: string; sessionId?: string },
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const { format } = resolveGlobalFlags(command, config);
  const handover = await import("./session/handover.js");
  const { SeatActivationRefusalError } = await import("./session/seat-activate.js");
  try {
    const brief = await handover.readHandoverBrief(flags.brief);
    const warning = handover.handoverBriefSizeWarning(brief);
    if (warning) {
      process.stderr.write(`${warning}\n`);
    }
    const caller = await resolveHandoverCaller(flags.sessionId, handover.HandoverRefusalError);
    const successorId = await createOrAdoptHandoverSuccessor(
      caller,
      handover,
      explicitAgentName,
      command,
      config,
    );
    dieAfterHandoverCreateForTest();
    const result = await activateHandoverSuccessor(caller, successorId);
    await emitSeatDivergenceLine(result.successorId, result.divergence);
    const turn = {
      ...result,
      notice:
        result.notice +
        handover.composeHandoverPrompt({
          predecessorId: caller.acpxRecordId,
          briefPath: brief.path,
        }),
    };
    const outcome = await deliverOrSkipNotice(turn, true);
    if (outcome.kind === "failed") {
      process.exitCode = 1;
    }
    printHandoverResult(format, { turn, outcome, brief, predecessorId: caller.acpxRecordId });
    await noteIfHandoverBelowAlarm(caller);
  } catch (error) {
    if (
      error instanceof handover.HandoverRefusalError ||
      error instanceof SeatActivationRefusalError
    ) {
      if (!emitJsonResult(format, { ok: false, code: error.code, error: error.message })) {
        process.stderr.write(`handover: ${error.code}: ${error.message}\n`);
      }
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

/**
 * Brick 4bc23c1e — the activation of a handover compares against the CALLER, never against whoever the
 * seat names by now. When another handover from the same session got there first, this run refuses
 * (`CONCURRENT_HANDOVER`, exit 1), activates nothing, and NAMES the successor it leaves prepared: a later
 * retry cannot adopt it, because the caller is no longer the seat's holder (`NOT_HOLDER`).
 */
async function activateHandoverSuccessor(
  caller: SessionRecord,
  successorId: string,
): Promise<import("./session/seat-activate.js").SeatActivationOutcome> {
  const { activateSeatHolder, SeatActivationRefusalError } =
    await import("./session/seat-activate.js");
  try {
    return await activateSeatHolder(String(caller.seatId), successorId, {
      expectedHolderId: caller.acpxRecordId,
    });
  } catch (error) {
    if (
      error instanceof SeatActivationRefusalError &&
      (error.code === "CONCURRENT_HANDOVER" || error.code === "CONCURRENT_ACTIVATION")
    ) {
      process.stderr.write(
        `${await leftoverSuccessorAdvice(String(caller.seatId), successorId)}\n`,
      );
      if (error.code === "CONCURRENT_ACTIVATION") {
        // The CAS text ends "re-run to activate <successor>" — right for `sessions activate`, wrong here:
        // a re-run of a handover whose caller lost the seat is refused NOT_HOLDER.
        throw new SeatActivationRefusalError(
          "CONCURRENT_HANDOVER",
          `seat ${caller.seatId} moved while this handover was activating: it no longer names ` +
            `${caller.acpxRecordId} as its holder. Another handover from the same session won; ` +
            `nothing was activated by this run.`,
        );
      }
    }
    throw error;
  }
}

/**
 * What to tell the operator about the successor a refused handover run was holding, read from the seat
 * and the record AT REFUSAL TIME: in an overlap of two retries that both adopted one orphan, the run that
 * lost is holding the successor the winner just activated, and "close it" would close the live holder.
 * Close advice only for a successor that is still prepared and is not the seat's active holder.
 */
async function leftoverSuccessorAdvice(seatId: string, successorId: string): Promise<string> {
  const seat = seatFromStore(await readSeatStore(sessionBaseDir()), seatId);
  if (seat?.activeHolderId === successorId) {
    return `handover: another run of this handover already activated ${successorId}; there is nothing to do.`;
  }
  let record: SessionRecord;
  try {
    record = await resolveSessionRecord(successorId);
  } catch {
    return `handover: the successor ${successorId} could not be read; this run activated nothing.`;
  }
  return isNeverActivatedOpenHolder(record)
    ? `handover: the successor ${successorId} was left prepared and is not activated; close it ` +
        `(acpx sessions close --session-id ${successorId}).`
    : `handover: this run activated nothing; the successor ${successorId} is no longer prepared.`;
}

/**
 * ⚠️ TEST SEAM, honoured ONLY under a non-empty `NODE_TEST_CONTEXT` (`node --test` sets it; a production
 * process never has it): kills this process between the handover's create and its activation — the exact
 * window brick 4bc23c1e is about — so a test can leave the prepared successor behind and retry.
 */
function dieAfterHandoverCreateForTest(): void {
  if (
    (process.env.NODE_TEST_CONTEXT ?? "") !== "" &&
    process.env.ACPX_TEST_HANDOVER_DIE_AFTER_CREATE === "1"
  ) {
    process.kill(process.pid, "SIGKILL");
  }
}

/**
 * Brick 4bc23c1e — the caller is still the seat's active holder, so an earlier run of this very handover
 * may have died after writing its successor and before activating it: adopt that one, otherwise create
 * the successor (marked as this caller's) — and name any other prepared holder the seat has.
 */
async function createOrAdoptHandoverSuccessor(
  caller: SessionRecord,
  handover: typeof import("./session/handover.js"),
  explicitAgentName: string | undefined,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<string> {
  const { adopt, others } = handover.chooseHandoverSuccessor(
    caller.acpxRecordId,
    await preparedHoldersOfSeat(String(caller.seatId), caller.acpxRecordId),
  );
  const othersNote = handover.preparedHoldersNote(others);
  if (othersNote) {
    process.stderr.write(`${othersNote}\n`);
  }
  if (adopt) {
    process.stderr.write(
      `handover: adopting ${adopt.id}, the successor an earlier run of this handover left prepared\n`,
    );
    return adopt.id;
  }
  const { created } = await createSessionFromNewFlags(
    explicitAgentName,
    { from: caller.acpxRecordId, metadata: { [HANDOVER_FROM_KEY]: caller.acpxRecordId } },
    command,
    config,
  );
  return created.acpxRecordId;
}

/**
 * The seat's holders that were created and never activated — no ordinal, not active, open, not archived
 * — read from their RECORDS (the index only narrows the scan to the seat's own entries). A scan over the
 * index, run only by a handover: a rare, operator-or-agent path, like `firstHolderOfSeat`.
 */
async function preparedHoldersOfSeat(seatId: string, callerId: string): Promise<PreparedHolder[]> {
  const prepared: PreparedHolder[] = [];
  for (const entry of await listSessionIndexEntries()) {
    if (entry.seatId !== seatId || entry.acpxRecordId === callerId || entry.closed) {
      continue;
    }
    let record: SessionRecord;
    try {
      record = await resolveSessionRecord(entry.acpxRecordId);
    } catch {
      continue;
    }
    if (isNeverActivatedOpenHolder(record)) {
      prepared.push({
        id: record.acpxRecordId,
        createdAt: record.createdAt,
        handoverFrom: record.metadata?.[HANDOVER_FROM_KEY],
      });
    }
  }
  return prepared;
}

function isNeverActivatedOpenHolder(record: SessionRecord): boolean {
  return (
    !isArchivedRecord(record) &&
    record.closed !== true &&
    record.holderActive !== true &&
    record.holderOrdinal === undefined
  );
}

/** Brick bbe2bc47 A6: the last thing a handover from far below the alarm prints. */
async function noteIfHandoverBelowAlarm(caller: SessionRecord): Promise<void> {
  const note = handoverBelowAlarmNote(
    caller.acpx?.context_fill,
    await readSeatContextAlarmLevel(sessionBaseDir(), caller.seatId),
  );
  if (note) {
    process.stderr.write(`${note}\n`);
  }
}

function printHandoverResult(
  format: OutputFormat,
  params: {
    turn: Parameters<typeof printActivationText>[0];
    outcome: NoticeOutcome;
    brief: { path: string; bytes: number };
    predecessorId: string;
  },
): void {
  const { turn, outcome, brief } = params;
  const seatUrl = seatAddressFor(turn.seatId);
  if (
    emitJsonResult(format, {
      ok: outcome.kind !== "failed",
      action: "session_handover",
      seatId: turn.seatId,
      seatUrl,
      predecessorId: params.predecessorId,
      successorId: turn.successorId,
      holderOrdinal: turn.ordinal,
      brief: brief.path,
      briefBytes: brief.bytes,
      handoverDelivery: noticeDeliveryJson(outcome),
    }) ||
    format === "quiet"
  ) {
    return;
  }
  printActivationText(turn, outcome, false);
  process.stdout.write(`seat: ${seatUrl}\n`);
}

/** The handing-over session: `--session-id`, else the caller's own `$ACPX_SESSION_URL`. */
async function resolveHandoverCaller(
  sessionId: string | undefined,
  Refusal: typeof import("./session/handover.js").HandoverRefusalError,
): Promise<SessionRecord> {
  const ref = sessionId ?? parseSessionIdFromUrl(process.env.ACPX_SESSION_URL?.trim() || undefined);
  if (!ref) {
    throw new Refusal(
      "NO_CALLER",
      "no session to hand over — run it from inside the session ($ACPX_SESSION_URL) or pass --session-id <id>",
    );
  }
  const caller = await resolveSessionRecord(ref);
  if (!caller.seatId) {
    throw new Refusal(
      "NO_SEAT",
      `session ${caller.acpxRecordId} holds no seat, so it has nothing to hand over; nothing was created`,
    );
  }
  await refuseUnlessActiveHolder(caller, caller.seatId, Refusal);
  return caller;
}

/** TE D3 — only the seat's ACTIVE holder may hand it over. A retired holder doing so would
 *  retire the live holder (another agent) behind its back. */
async function refuseUnlessActiveHolder(
  caller: SessionRecord,
  seatId: string,
  Refusal: typeof import("./session/handover.js").HandoverRefusalError,
): Promise<void> {
  const seat = seatFromStore(await readSeatStore(sessionBaseDir()), seatId);
  if (!seat) {
    throw new Refusal(
      "NO_SEAT",
      `seat ${seatId} has no row in the seat store (run \`acpx seats backfill\`); nothing was created`,
    );
  }
  if (seat.activeHolderId !== caller.acpxRecordId) {
    const holder = seat.activeHolderId ?? "nobody (the seat is vacant)";
    throw new Refusal(
      "NOT_HOLDER",
      `session ${caller.acpxRecordId} is not the active holder of seat ${seatAddressFor(seat.seatId)} — ` +
        `its current holder is ${holder}. Only the active holder hands a seat over; nothing was created`,
    );
  }
}

/** The seat's `<base>/?seat=<id>` address, or the bare id where this box names no base. */
function seatAddressFor(seatId: string): string {
  const base = resolveAcpxUiBaseUrl(process.env)?.replace(/\/+$/, "");
  return base ? `${base}/?seat=${seatId}` : seatId;
}

/** The line `set-os` prints, verbatim from v5 §3 row 12. */
const SET_OS_EFFECT_NOTE =
  "takes effect at the session's next agent start; codex keeps the primer it was created with (its commands and PATH follow).";

/**
 * `acpx sessions set-os <session> <default|path>` (P3a §5): the ONE writer of a session's stored OS
 * choice after creation. Validated like `--os` (a refusal is exit 2 and writes nothing), written in
 * place with no agent connection, and the live owner is NOT restarted — the next spawn reads the new
 * value through the context builder. `default` DELETES `atrium_os`. Addressed by id or `?session=` URL,
 * never by a name.
 */
export async function handleSessionsSetOs(
  session: string,
  choice: string,
  flags: { dryRun?: boolean },
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const validated = validateOsChoice(choice);
  if (!validated.ok) {
    throw new InvalidArgumentError(`set-os ${choice}: ${validated.reason}`);
  }
  const record = await resolveSessionRecord(parseSessionIdFromUrl(session) ?? session);
  const change = {
    previous: normaliseStoredChoice(record.metadata?.[ATRIUM_OS_KEY]) ?? "default",
    choice: validated.choice ?? "default",
    dryRun: flags.dryRun === true,
  };
  if (!change.dryRun) {
    await writeOsChoice(record, validated.choice);
  }
  printSetOsResult(record.acpxRecordId, change, globalFlags.format);
}

/**
 * In place, never a copy of the record: the parse-time metadata baseline is keyed on THIS object, and it
 * is what lets the per-key merge apply the `default` DELETE against the file on disk.
 */
async function writeOsChoice(record: SessionRecord, choice: string | undefined): Promise<void> {
  const metadata: Record<string, string> = { ...record.metadata };
  if (choice === undefined) {
    delete metadata[ATRIUM_OS_KEY];
  } else {
    metadata[ATRIUM_OS_KEY] = choice;
  }
  record.metadata = Object.keys(metadata).length > 0 ? metadata : undefined;
  await writeSessionRecord(record);
}

function printSetOsResult(
  acpxRecordId: string,
  change: { previous: string; choice: string; dryRun: boolean },
  format: OutputFormat,
): void {
  const json = {
    acpxRecordId,
    previous: change.previous,
    choice: change.choice,
    ...(change.dryRun ? { dryRun: true } : {}),
  };
  if (emitJsonResult(format, json) || format === "quiet") {
    return;
  }
  const verb = change.dryRun ? "would set" : "set";
  process.stdout.write(
    `${acpxRecordId}: OS ${verb} ${change.previous} -> ${change.choice}\n${SET_OS_EFFECT_NOTE}\n`,
  );
}

export async function handleSessionsSetParent(
  flags: SessionsSetParentFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const { setSessionParent, SetParentRefusalError } = await loadSessionModule();

  const inputs = await resolveSetParentInputs(flags);
  if ("code" in inputs) {
    emitSetParentRefusal(inputs.code, inputs.message, globalFlags.format);
    return;
  }

  try {
    const result = await setSessionParent({
      target: inputs.target,
      parent: inputs.parent,
      dryRun: flags.dryRun === true,
    });
    printSetParentResult(result, globalFlags.format);
  } catch (error) {
    if (error instanceof SetParentRefusalError) {
      emitSetParentRefusal(error.code, error.message, globalFlags.format);
      return;
    }
    throw error;
  }
}

/** Every flag-level refusal, decided before the session store is touched. */
async function resolveSetParentInputs(
  flags: SessionsSetParentFlags,
): Promise<
  | { target: SetParentTarget; parent: { id: string; url?: string } | null }
  | { code: SetParentRefusalCode | "USAGE"; message: string }
> {
  if (flags.parent === false) {
    return resolveSetParentClearInputs(flags);
  }
  if (setParentDetachAttempted(flags)) {
    return {
      code: "PARENT_DETACH_UNSUPPORTED",
      message:
        "an empty parent flag is not a clear; pass --no-parent to clear the parent, or a real --parent-seat, --parent-id or --parent-session-url",
    };
  }
  const target = resolveSetParentTarget(flags);
  if (typeof target === "string") {
    return { code: "USAGE", message: target };
  }
  const parent = await resolveSetParentNewParent(flags);
  return "code" in parent ? parent : { target, parent };
}

/** `--no-parent`: exactly one target session, and no parent flag beside it (even an empty one). */
function resolveSetParentClearInputs(
  flags: SessionsSetParentFlags,
): { target: SetParentTarget; parent: null } | { code: "USAGE"; message: string } {
  const parentFlagGiven = [flags.parentSeat, flags.parentId, flags.parentSessionUrl].some(
    (value) => value !== undefined,
  );
  if (parentFlagGiven) {
    return {
      code: "USAGE",
      message:
        "--no-parent cannot be combined with --parent-seat, --parent-id or --parent-session-url",
    };
  }
  const target = resolveSetParentTarget(flags);
  if (typeof target === "string") {
    return { code: "USAGE", message: target };
  }
  if (target.kind !== "session") {
    return {
      code: "USAGE",
      message:
        "--no-parent clears ONE session's parent: name it with --session-id, not --children-of",
    };
  }
  return { target, parent: null };
}

/**
 * The new parent, from flags ONLY.
 *
 * ⚠️ TWO parent flags given is a usage error here, deliberately UNLIKE the spawn path
 * where `--parent-session-url` quietly wins. There that precedence resolves an
 * env/flag mix; here both are explicit and disagreeing can only be a mistake.
 *
 * A SEAT parent (`--parent-seat`, or `--parent-session-url ?seat=`) is that seat's ACTIVE
 * holder; an unresolvable seat is refused with its own cause (PARENT_NOT_FOUND), never
 * misreported as "no parent flag given" (the verifier's row 4f).
 */
async function resolveSetParentNewParent(
  flags: SessionsSetParentFlags,
): Promise<{ id: string; url?: string } | { code: "USAGE" | "PARENT_NOT_FOUND"; message: string }> {
  const given = [flags.parentSeat, flags.parentId, flags.parentSessionUrl].filter((v) => v?.trim());
  if (given.length > 1) {
    return {
      code: "USAGE",
      message: "--parent-seat, --parent-id and --parent-session-url are mutually exclusive",
    };
  }
  try {
    // NO ENV FALLBACK — see resolveParentSessionRefFromFlagOrEnv. A missing parent
    // flag is a usage error, never "adopt the caller".
    const parentRef = await resolveParentSessionRefFromFlagOrEnv(flags, {
      allowEnvFallback: false,
    });
    if (!parentRef) {
      return {
        code: "USAGE",
        message:
          "set-parent requires exactly one of --parent-seat <seat>, --parent-id <uuid> or --parent-session-url <url>",
      };
    }
    return { id: parentRef.id, ...(parentRef.url ? { url: parentRef.url } : {}) };
  } catch (error) {
    if (error instanceof NoSessionError) {
      return { code: "PARENT_NOT_FOUND", message: error.message };
    }
    if (error instanceof InvalidArgumentError) {
      return { code: "USAGE", message: error.message };
    }
    throw error;
  }
}

export { parseHistoryLimit, NoSessionError, loadSessionModule };

/**
 * `acpx sessions reindex` — re-project EVERY index entry from its own record
 * (brick ebfe4c3c, CONTRACT §2.4). A thin surface over the existing
 * `rebuildSessionIndex`: it holds the index lock, reads records only, and rewrites
 * only `index.json` — so it is idempotent and safe to repeat.
 *
 * WHY IT EXISTS: an entry is re-projected only when its own record is written.
 * After an acpx deploy that adds an index field, every CLOSED session keeps its
 * pre-change entry forever, and stale queue owners strip unknown fields on their
 * own rewrites until they recycle. This is the rollout step that backfills both —
 * run after the refresh and again at the post-merge smoke. (The routine
 * `sessions prune` rebuild is NOT a substitute: it is a deletion verb.)
 *
 * A SUBCOMMAND of `sessions`, which is already in `TOP_LEVEL_VERBS`, so the
 * two-registration trap cannot apply.
 */
export async function handleSessionsReindex(
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const started = Date.now();
  const index = await rebuildSessionIndex(sessionBaseDir(), "operator reindex");
  const ms = Date.now() - started;
  if (
    emitJsonResult(globalFlags.format, {
      action: "sessions_reindexed",
      entries: index.entries.length,
      files: index.files.length,
      ms,
    })
  ) {
    return;
  }
  process.stdout.write(
    `reindexed ${index.entries.length} entries (${index.files.length} record files) in ${ms} ms\n`,
  );
}

/**
 * `acpx sessions repair-account-seam` — the one-shot sweep of records the
 * Claude-family account seam already wedged (CONCEPTION §5.5, brick
 * https://acpx.devbox.nativai.de/?brick=07bc257a).
 *
 * A SUBCOMMAND of `sessions`, deliberately, not a new top-level verb: a top-level
 * verb needs two registrations (`registerDefaultCommands` AND `TOP_LEVEL_VERBS`
 * in `src/cli-core.ts`) and adding only the first makes the token resolve as an
 * AGENT NAME, so a typo becomes a prompt delivery. `sessions` is already in that
 * set, so this cannot acquire that failure mode.
 */
export async function handleSessionsRepairAccountSeam(
  flags: { dryRun?: boolean; backupDir?: string },
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  const globalFlags = resolveGlobalFlags(command, config);
  const result = await repairAccountSeamRecords({
    dryRun: flags.dryRun,
    ...(flags.backupDir ? { backupDir: flags.backupDir } : {}),
  });
  if (emitJsonResult(globalFlags.format, { action: "account_seam_repaired", ...result })) {
    return;
  }
  if (globalFlags.format === "quiet") {
    process.stdout.write(`${result.repaired.length}\n`);
    return;
  }
  process.stdout.write(`${formatAccountSeamRepairResult(result)}\n`);
}
