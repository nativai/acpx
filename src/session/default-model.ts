import type { SessionModelState } from "@agentclientprotocol/sdk";
import { findAdvertisedComposedModel } from "../acp/model-support.js";
import { AGENT_REGISTRY } from "../agent-registry.js";
import type { SessionAgentOptions } from "../runtime/engine/session-options.js";
import type { SessionRecord } from "../types.js";

/**
 * The model of a Codex session for which nobody named one (brick c476e539).
 *
 * A pin that came from here carries `model_source: "default"`, and only such a pin may be moved: OpenAI
 * retires models, and a session nobody chose a model for must still start. {@link servedCodexDefault}
 * picks the replacement from the list the adapter hands over at connect. A model somebody NAMED is never
 * replaced; it is refused when it is not served.
 */
export const DEFAULT_CODEX_MODEL = "gpt-6.1-sol[medium]";

const EFFORT_SUFFIX = /\[([^[\]]+)\]$/;
/** `--model default`, `--model default[high]`: the caller says that nobody named a model. */
const DEFAULT_REQUEST = /^default(?:\[([^[\]]+)\])?$/i;

function isBuiltInCodexCommand(agentCommand: string | undefined): boolean {
  return agentCommand?.trim() === AGENT_REGISTRY.codex.trim();
}

function defaultRequest(model: string | undefined): RegExpExecArray | null {
  return DEFAULT_REQUEST.exec(model?.trim() ?? "");
}

/** No model at all, or the word for it. */
function unnamedModel(model: string | undefined): RegExpExecArray | null {
  return defaultRequest(model?.trim() || "default");
}

function effortOf(modelId: string): string | undefined {
  return EFFORT_SUFFIX.exec(modelId)?.[1];
}

function withEffort(modelId: string, effort: string): string {
  return `${modelId.replace(EFFORT_SUFFIX, "")}[${effort}]`;
}

export function isCodexDefaultRequest(agentCommand: string, model: string | undefined): boolean {
  return isBuiltInCodexCommand(agentCommand) && defaultRequest(model) !== null;
}

/** `"default"` for a Codex pin nobody named, else `undefined` — so no other harness is ever affected. */
export function codexDefaultSource(
  agentCommand: string | undefined,
  modelSource: string | undefined,
): "default" | undefined {
  return modelSource === "default" && isBuiltInCodexCommand(agentCommand) ? "default" : undefined;
}

function askedEffort(options: SessionAgentOptions | undefined): string | undefined {
  const flag = options?.reasoningEffort?.trim().toLowerCase();
  return flag && flag !== "default" ? flag : undefined;
}

export function withDefaultModelForNewSession(
  agentCommand: string,
  sessionOptions: SessionAgentOptions | undefined,
): SessionAgentOptions | undefined {
  const unnamed = unnamedModel(sessionOptions?.model);
  if (!unnamed || !isBuiltInCodexCommand(agentCommand)) {
    return sessionOptions;
  }
  const effort = askedEffort(sessionOptions) ?? unnamed[1]?.toLowerCase();
  return {
    ...sessionOptions,
    model: effort ? withEffort(DEFAULT_CODEX_MODEL, effort) : DEFAULT_CODEX_MODEL,
    modelSource: "default",
  };
}

/**
 * What a default pin becomes on the connected adapter: the pin itself, else today's default, else the
 * model Codex names as current. A depth other than the default's was asked for and is kept.
 */
export function servedCodexDefault(pin: string, models: SessionModelState): string {
  const effort = effortOf(pin);
  const depthAsked = effort !== undefined && effort !== effortOf(DEFAULT_CODEX_MODEL);
  const today = effort ? withEffort(DEFAULT_CODEX_MODEL, effort) : DEFAULT_CODEX_MODEL;
  const served = [pin, today].find((id) =>
    depthAsked
      ? findAdvertisedComposedModel(models, id) !== undefined
      : models.availableModels.some((model) => model.modelId === id),
  );
  const current = models.currentModelId.trim();
  if (served !== undefined || !current) {
    return served ?? pin;
  }
  const chosen = depthAsked ? withEffort(current, effort) : current;
  process.stderr.write(
    `[acpx] the default Codex model ${today} is not offered; using ${chosen}, the one Codex names as current\n`,
  );
  return chosen;
}

/** {@link codexDefaultSource} of a new session's options. */
export function codexDefaultOf(
  agentCommand: string,
  options: SessionAgentOptions | undefined,
): "default" | undefined {
  return codexDefaultSource(agentCommand, options?.modelSource);
}

/** {@link codexDefaultSource} of a stored session's pin. */
export function codexDefaultPin(record: SessionRecord): "default" | undefined {
  return codexDefaultSource(record.agentCommand, record.acpx?.session_options?.model_source);
}

/** A new session's options with the model its default became on the adapter. */
export function withAppliedDefault(
  agentCommand: string,
  options: SessionAgentOptions | undefined,
  effectiveModelId: string | undefined,
): SessionAgentOptions | undefined {
  return effectiveModelId && codexDefaultOf(agentCommand, options)
    ? { ...options, model: effectiveModelId }
    : options;
}

/**
 * The model a turn asks for, read AFTER the connect. The turn's options were captured before it, so for
 * a default they can still name the model the connect has just moved away from.
 */
export function requestedTurnModel(
  record: SessionRecord,
  options: SessionAgentOptions | undefined,
): string | undefined {
  return codexDefaultOf(record.agentCommand, options)
    ? (record.acpx?.session_options?.model ?? options?.model)
    : options?.model;
}
