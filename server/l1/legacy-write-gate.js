import { CHAIN_ID as LEGACY_WRITE_CUTOVER_CHAIN_ID } from "../../shared/l1-domain.js";
// Opt-in cutover gate freezing legacy postfiatd/XRPL write paths once
// TASKNODE_LEGACY_PFTL_WRITES_DISABLED="true" or TASKNODE_L1_ONLY="true" is set.
// Read-only archive access remains unaffected.

export { LEGACY_WRITE_CUTOVER_CHAIN_ID };
export const LEGACY_WRITE_DISABLED_ERROR = "legacy_pftl_writes_disabled";

function truthyEnvFlag(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on";
}

export function isLegacyPftlWritesDisabled(env = process.env) {
  return (
    truthyEnvFlag(env?.TASKNODE_LEGACY_PFTL_WRITES_DISABLED) ||
    truthyEnvFlag(env?.TASKNODE_L1_ONLY)
  );
}

export function legacyWriteGonePayload(
  action = "legacy_pftl_write",
  { chainId = LEGACY_WRITE_CUTOVER_CHAIN_ID, message = "", actionRequired = "" } = {}
) {
  const cleanAction = String(action || "legacy_pftl_write").trim() || "legacy_pftl_write";
  const cleanChainId = String(chainId || LEGACY_WRITE_CUTOVER_CHAIN_ID).trim() || LEGACY_WRITE_CUTOVER_CHAIN_ID;
  const resolvedMessage =
    String(message || "").trim() ||
    `Legacy postfiatd write action "${cleanAction}" is permanently disabled after cutover to ${cleanChainId}; read-only archive access remains available.`;
  const resolvedActionRequired =
    String(actionRequired || "").trim() ||
    `Switch your account network mode to Post Fiat L1 (${cleanChainId}) and link an Option D wallet to continue.`;

  return {
    ok: false,
    status: 410,
    error: LEGACY_WRITE_DISABLED_ERROR,
    action: cleanAction,
    chainId: cleanChainId,
    message: resolvedMessage,
    actionRequired: resolvedActionRequired,
  };
}

export function legacyWriteGoneResponse(action = "legacy_pftl_write", options = {}) {
  return {
    status: 410,
    body: legacyWriteGonePayload(action, options),
  };
}

export function legacyWriteGoneError(action = "legacy_pftl_write", options = {}) {
  const payload = legacyWriteGonePayload(action, options);
  const error = new Error(payload.message);
  error.status = 410;
  error.code = payload.error;
  error.action = payload.action;
  error.chainId = payload.chainId;
  error.actionRequired = payload.actionRequired;
  error.payload = payload;
  return error;
}
