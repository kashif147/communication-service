import crypto from "crypto";

// Outbound-email recipient restriction. Every SES send goes through sendSesMessage
// (services/ses.service.js), so this one check covers every email path in the platform.
//
// Active when DEPLOYMENT_ENV=uat (fail closed: with no allowlist nothing is sent) or whenever
// EMAIL_RECIPIENT_ALLOWLIST is set; with neither (DEV, production) sending is unchanged.
// EMAIL_RECIPIENT_ALLOWLIST is a comma-separated list of exact addresses, case-insensitive.
//
// A blocked send is suppressed, not thrown: eventRegistrationComms re-throws send errors, which
// makes the RabbitMQ middleware republish the source event to every queue bound to its key, and
// campaignEngine schedules retries for failed sends. sendSesMessage returns
// { messageId: null, suppressed: true }; every caller records it as not sent (outbound
// "skipped" / campaign recipient "suppressed", reason SUPPRESSED_REASON) and never as "sent".

export const SUPPRESSED_REASON = "recipient_not_allowlisted";

export function isSuppressedResult(result) {
  return result?.suppressed === true;
}

export function parseAllowlist(raw) {
  return new Set(
    String(raw || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function isRecipientRestrictionActive(env = process.env) {
  return (
    String(env.DEPLOYMENT_ENV || "").trim().toLowerCase() === "uat" ||
    String(env.EMAIL_RECIPIENT_ALLOWLIST || "").trim() !== ""
  );
}

// "Name <a@b.c>" -> "a@b.c"; anything listing more than one address is never allowed.
function normalizeAddress(toAddress) {
  const raw = String(toAddress || "").trim();
  const angle = raw.match(/<([^<>]+)>\s*$/);
  const addr = (angle ? angle[1] : raw).trim().toLowerCase();
  if (!addr || /[,;\s]/.test(addr)) return null;
  return addr;
}

export function isRecipientAllowed(toAddress, env = process.env) {
  if (!isRecipientRestrictionActive(env)) return true;
  const addr = normalizeAddress(toAddress);
  return addr !== null && parseAllowlist(env.EMAIL_RECIPIENT_ALLOWLIST).has(addr);
}

// Logged instead of the address itself.
export function recipientFingerprint(toAddress) {
  return crypto
    .createHash("sha256")
    .update(String(toAddress || "").trim().toLowerCase())
    .digest("hex")
    .slice(0, 12);
}
