// services/emailRecipientGuard.js + sendSesMessage: UAT fails closed (allowlist only), DEV/production
// unchanged unless EMAIL_RECIPIENT_ALLOWLIST is set; a blocked send is suppressed, never thrown.
import test from "node:test";
import assert from "node:assert";
import {
  isRecipientAllowed,
  isRecipientRestrictionActive,
  parseAllowlist,
  recipientFingerprint,
} from "../services/emailRecipientGuard.js";

const UAT = { DEPLOYMENT_ENV: "uat" };
const withList = (list, extra = {}) => ({ ...extra, EMAIL_RECIPIENT_ALLOWLIST: list });

test("no DEPLOYMENT_ENV=uat and no allowlist -> unrestricted (DEV/production unchanged)", () => {
  for (const env of [{}, { DEPLOYMENT_ENV: "dev" }, { DEPLOYMENT_ENV: "production" }, { EMAIL_RECIPIENT_ALLOWLIST: "  " }]) {
    assert.strictEqual(isRecipientRestrictionActive(env), false);
    assert.strictEqual(isRecipientAllowed("anyone@example.org", env), true);
  }
});

test("DEPLOYMENT_ENV=uat without an allowlist -> every recipient blocked (fail closed)", () => {
  assert.strictEqual(isRecipientRestrictionActive(UAT), true);
  assert.strictEqual(isRecipientAllowed("anyone@example.org", UAT), false);
  assert.strictEqual(isRecipientAllowed("anyone@example.org", { DEPLOYMENT_ENV: " UAT " }), false);
  assert.strictEqual(isRecipientAllowed("anyone@example.org", withList("", UAT)), false);
});

test("UAT with an allowlist -> only listed addresses, case- and whitespace-insensitive", () => {
  const env = withList(" Tester.One@Example.org , tester2@example.org ", UAT);
  assert.strictEqual(isRecipientAllowed("tester.one@example.org", env), true);
  assert.strictEqual(isRecipientAllowed("  TESTER2@EXAMPLE.ORG ", env), true);
  assert.strictEqual(isRecipientAllowed("Tester One <tester.one@example.org>", env), true);
  assert.strictEqual(isRecipientAllowed("member@example.org", env), false);
  assert.strictEqual(isRecipientAllowed("tester.one@example.org.evil.test", env), false);
  assert.strictEqual(isRecipientAllowed("example.org", env), false);
});

test("empty, missing or multi-address recipients are never allowed while restricted", () => {
  const env = withList("tester.one@example.org", UAT);
  for (const to of [undefined, null, "", "   ", "tester.one@example.org,member@example.org", "tester.one@example.org; member@example.org"]) {
    assert.strictEqual(isRecipientAllowed(to, env), false, String(to));
  }
});

test("an allowlist outside UAT also restricts (explicit opt-in)", () => {
  const env = withList("tester.one@example.org", { DEPLOYMENT_ENV: "dev" });
  assert.strictEqual(isRecipientRestrictionActive(env), true);
  assert.strictEqual(isRecipientAllowed("tester.one@example.org", env), true);
  assert.strictEqual(isRecipientAllowed("member@example.org", env), false);
});

test("parseAllowlist trims, lower-cases and drops empty entries; fingerprint never contains the address", () => {
  assert.deepStrictEqual([...parseAllowlist(" A@x.org,,b@X.org , ")], ["a@x.org", "b@x.org"]);
  const fp = recipientFingerprint("Member@Example.org");
  assert.match(fp, /^[0-9a-f]{12}$/);
  assert.strictEqual(fp, recipientFingerprint(" member@example.org "));
});

test("sendSesMessage: blocked recipient is suppressed (no throw, no SES call); allowed recipient reaches the normal path", async () => {
  const saved = { ...process.env };
  try {
    for (const k of ["SES_FROM_ADDRESS", "SES_FROM", "EMAIL_FROM_ADDRESS", "DEFAULT_FROM_EMAIL", "MAIL_FROM", "REACT_APP_EMAIL_FROM_ADDRESS"]) delete process.env[k];
    process.env.DEPLOYMENT_ENV = "uat";
    process.env.EMAIL_RECIPIENT_ALLOWLIST = "tester.one@example.org";
    const { sendSesMessage } = await import("../services/ses.service.js");
    // Suppressed before the from-address check and before any SES client exists.
    const res = await sendSesMessage({ toAddress: "member@example.org", subject: "s", htmlBody: "<p>b</p>", tags: { type: "EVENT_REGISTRATION" } });
    assert.deepStrictEqual(res, { messageId: null, suppressed: true });
    // An allowed recipient passes the guard and hits the unchanged validation (no from address -> throws
    // before any network call), proving the guard does not swallow allowed sends.
    await assert.rejects(
      sendSesMessage({ toAddress: "Tester.One@example.org", subject: "s", htmlBody: "<p>b</p>" }),
      /SES from address is not configured/
    );
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("sendSesMessage on DEV settings (no DEPLOYMENT_ENV=uat, no allowlist): any recipient reaches SES unchanged", async () => {
  const saved = { ...process.env };
  const { SESv2Client } = await import("@aws-sdk/client-sesv2");
  const origSend = SESv2Client.prototype.send;
  const calls = [];
  SESv2Client.prototype.send = async function (cmd) {
    calls.push(cmd.input);
    return { MessageId: "fake-ses-dev" };
  };
  try {
    delete process.env.DEPLOYMENT_ENV;
    delete process.env.EMAIL_RECIPIENT_ALLOWLIST;
    process.env.SES_FROM_ADDRESS = "no-reply@example.org";
    const { sendSesMessage } = await import("../services/ses.service.js");
    const res = await sendSesMessage({ toAddress: "member@example.org", subject: "s", htmlBody: "<p>b</p>" });
    assert.equal(res.suppressed, undefined);
    assert.equal(res.messageId, "fake-ses-dev");
    assert.deepStrictEqual(calls.map((c) => c.Destination.ToAddresses[0]), ["member@example.org"]);
  } finally {
    SESv2Client.prototype.send = origSend;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
