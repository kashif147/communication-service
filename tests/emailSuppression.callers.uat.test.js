// UAT outbound-email restriction across all 9 sendSesMessage callers (no DB, no network).
// Real callers + real ses.service guard; models are in-memory fakes; SES is faked on
// SESv2Client.prototype.send so every would-be send is counted. Network collaborators
// (OneDrive, blob, profiles, users, PDF conversion, audit, RabbitMQ publisher) are module mocks.
// RabbitMQ-triggered callers are driven through the real middleware consumer.handleMessage with a
// fake channel, so "no retry / no republication" is asserted at the ack boundary.
// Run: node --test --experimental-test-module-mocks tests/emailSuppression.callers.uat.test.js
await import("./helpers/testEnv.js");
process.env.DEPLOYMENT_ENV = "uat";
const ALLOWED = "tester.one@example.org";
const BLOCKED = "member@example.org";
process.env.EMAIL_RECIPIENT_ALLOWLIST = ALLOWED;
process.env.SES_FROM_ADDRESS = "no-reply@example.org"; // UAT sets this in .env.uat

const { test, mock } = await import("node:test");
const assert = (await import("node:assert")).default;
const { installFakeModel, mkRes } = await import("./helpers/fakeModel.js");

const u = (p) => new URL(p, import.meta.url).href;
const published = [];
let profilesById = {};
mock.module(u("../services/onedrive.service.js"), {
  namedExports: { getOneDriveFile: async () => Buffer.from("docx"), uploadFileToSharedFolder: async () => ({}), updateOneDriveFile: async () => ({}), uploadOneDriveFile: async () => ({}) },
});
mock.module(u("../services/mailMerge.service.js"), { namedExports: { mergeTemplate: () => Buffer.from("merged") } });
mock.module(u("../services/azureBlob.service.js"), {
  namedExports: { uploadLetter: async () => {}, generateDownloadUrl: (p) => `https://blob.invalid/${p}` },
});
mock.module(u("../services/profileBatch.service.js"), {
  namedExports: { fetchProfilesBatch: async ({ profileIds }) => profileIds.map((id) => profilesById[String(id)]).filter(Boolean) },
});
mock.module(u("../services/bookmarkMerge.service.js"), {
  namedExports: { buildBookmarkMergeMap: async () => ({}), formatMultilineValueForHtml: (v) => v, formatBookmarkValueForHtmlReplacement: (v) => v },
});
mock.module(u("../services/docxPdfConversion.service.js"), { namedExports: { convertDocxToPdf: async () => Buffer.from("%PDF") } });
let issueRecipientEmail = ALLOWED;
mock.module(u("../services/userService.client.js"), {
  namedExports: {
    getUsersByRoleCodes: async () => [],
    getUserById: async (id) => ({ _id: id, userEmail: issueRecipientEmail, userFullName: "Test User" }),
    userDisplayName: (x) => x?.userFullName || null,
    userEmail: (x) => x?.userEmail || null,
  },
});
mock.module(u("../services/auditClient.service.js"), { namedExports: { logCampaignAudit: async () => {} } });
mock.module(u("../services/memberData.service.js"), { namedExports: { collectMemberData: async () => ({}) } });
mock.module(u("../rabbitMQ/index.js"), {
  namedExports: { publisher: { publish: async (eventType, data, opts) => (published.push({ eventType, data, opts }), { success: true }) } },
});

// SES fake: counts every SendEmailCommand that reaches the client.
const { SESv2Client } = await import("@aws-sdk/client-sesv2");
const sesCalls = [];
SESv2Client.prototype.send = async function (cmd) {
  sesCalls.push(cmd.input);
  return { MessageId: `fake-ses-${sesCalls.length}` };
};
const sesSentTo = () => sesCalls.map((c) => c.Destination.ToAddresses[0]);

const Template = (await import("../model/template.model.js")).default;
const OutboundCommunication = (await import("../model/outboundCommunication.model.js")).default;
const GeneratedLetter = (await import("../model/generatedLetter.model.js")).default;
const Campaign = (await import("../model/campaign.model.js")).default;
const CampaignRecipient = (await import("../model/campaignRecipient.model.js")).default;

const T = "aaaaaaaaaaaaaaaaaaaaaaaa";
const LETTER_TPL = "a000000000000000000000a1";
const EMAIL_TPL = "a000000000000000000000e1";
const CAMPAIGN = "c00000000000000000000001";
installFakeModel(Template, {
  docs: [
    { _id: LETTER_TPL, tenantId: T, name: "letter", fileId: "file-1", tempolateType: "Letter" },
    { _id: EMAIL_TPL, tenantId: T, name: "campaign-email", tempolateType: "Email", subject: "Hello {{firstName}}", htmlBody: "<p>Hi</p>" },
  ],
});
const outbound = installFakeModel(OutboundCommunication, { unique: [["tenantId", "idempotencyKey"]] });
installFakeModel(GeneratedLetter);
const campaigns = installFakeModel(Campaign);
const recipients = installFakeModel(CampaignRecipient);
process.env.GAP_LETTER_TEMPLATE_ID = LETTER_TPL;
process.env.UGRAD_GRADUATION_LETTER_TEMPLATE_ID = LETTER_TPL;

const { consumer } = await import("@projectShell/rabbitmq-middleware");
consumer.setLogger({ info() {}, warn() {}, error() {} });
consumer.retryDelay = 1; // a retry would republish within ms; asserted absent below
const { handleEventRegistrationConfirmed } = await import("../rabbitMQ/listeners/eventRegistration.listener.js");
const { handleIssuesDueDateApproaching } = await import("../rabbitMQ/listeners/issues.listener.js");
const { handleGapLetterRequested } = await import("../rabbitMQ/listeners/gapLetterComms.listener.js");
const { handleUndergraduateGraduationCommsRequested } = await import("../rabbitMQ/listeners/undergraduateGraduationComms.listener.js");
const { handlePaymentLinkEmailRequested, ROUTING_KEY: PAYMENT_LINK_KEY } = await import("../rabbitMQ/listeners/paymentLinkComms.listener.js");
const { runCampaignSend } = await import("../services/campaignEngine.service.js");
const campaignCtrl = await import("../controllers/campaign.controller.js");
const letterCtrl = await import("../controllers/letter.controller.js");

let seq = 0;
const uniq = (p) => `${p}-${++seq}`;
const outboundByKey = (k) => outbound.store.find((d) => d.idempotencyKey === k);
const outboundLike = (re) => outbound.store.filter((d) => re.test(d.idempotencyKey || "") && d.channel === "email");

// Drive one message through the real middleware consumer with a fake channel.
async function deliver(eventType, handler, data, envelope = {}) {
  consumer.handlers.set(eventType, handler);
  const ch = { acks: 0, nacks: 0, publishes: 0, ack() { this.acks++; }, nack() { this.nacks++; }, publish() { this.publishes++; } };
  const msg = {
    content: Buffer.from(JSON.stringify({ eventType, eventId: uniq("evt"), ...envelope, data })),
    properties: { headers: {} },
    fields: { routingKey: eventType, exchange: "test.events", redelivered: false },
  };
  await consumer.handleMessage(msg, ch, "test.queue");
  await new Promise((r) => setTimeout(r, 25)); // let any retry timer fire
  return ch;
}
const noRetry = (ch) => {
  assert.equal(ch.acks, 1, "acked once");
  assert.equal(ch.nacks, 0, "not dead-lettered");
  assert.equal(ch.publishes, 0, "not republished (no retry fan-out)");
};

function sesDelta(fn) {
  return async () => {
    const before = sesCalls.length;
    const out = await fn();
    return { out, calls: sesCalls.slice(before) };
  };
}

// ---------- harness control: a throwing handler IS retried (proves the assertions bite) ----------
test("control: a handler that throws is acked + republished by the middleware", async () => {
  const ch = await deliver("test.throws.v1", async () => { throw new Error("boom"); }, {});
  assert.equal(ch.acks, 1);
  assert.equal(ch.publishes, 1);
});

// ---------- 1. event registration (listener re-throws on error) ----------
async function eventRegistration(email) {
  const registrationId = uniq("reg");
  const run = sesDelta(() => deliver("events.registration.confirmed.v1", handleEventRegistrationConfirmed, {
    tenantId: T, registrationId, profileId: "p1", attendeeSnapshot: { email, firstName: "A" },
  }));
  const { out: ch, calls } = await run();
  return { ch, calls, rec: outbound.store.find((d) => d.idempotencyKey?.endsWith(`:${registrationId}`)) };
}
test("1 event registration: blocked -> skipped/recipient_not_allowlisted, no SES call, acked, no retry", async () => {
  const { ch, calls, rec } = await eventRegistration(BLOCKED);
  assert.equal(calls.length, 0);
  noRetry(ch);
  assert.equal(rec.status, "skipped");
  assert.equal(rec.error, "recipient_not_allowlisted");
});
test("1 event registration: allowed -> SES called once, recorded sent", async () => {
  const { ch, calls, rec } = await eventRegistration(ALLOWED);
  assert.deepEqual(calls.map((c) => c.Destination.ToAddresses[0]), [ALLOWED]);
  noRetry(ch);
  assert.equal(rec.status, "sent");
});

// ---------- 2. issues (due-date approaching) ----------
async function issueDueDate(email) {
  issueRecipientEmail = email;
  const issueId = uniq("issue");
  const { out: ch, calls } = await sesDelta(() => deliver("issues.duedate.approaching.v1", handleIssuesDueDateApproaching, {
    tenantId: T, issueId, ownerUserId: "u1",
  }))();
  return { ch, calls, rec: outboundLike(new RegExp(`:duedate:${issueId}:u1$`))[0] };
}
test("2 issues: blocked -> skipped/recipient_not_allowlisted, no SES call, acked, no retry", async () => {
  const { ch, calls, rec } = await issueDueDate(BLOCKED);
  assert.equal(calls.length, 0);
  noRetry(ch);
  assert.equal(rec.status, "skipped");
  assert.equal(rec.error, "recipient_not_allowlisted");
});
test("2 issues: allowed -> SES called once, recorded sent with provider id", async () => {
  const { ch, calls, rec } = await issueDueDate(ALLOWED);
  assert.equal(calls.length, 1);
  noRetry(ch);
  assert.equal(rec.status, "sent");
  assert.match(rec.providerMessageId, /^fake-ses-/);
});

// ---------- 3. gap letter ----------
async function gapLetter(email) {
  const dedupeKey = uniq("gap");
  const { out: ch, calls } = await sesDelta(() => deliver("members.gap-letter.requested.v1", handleGapLetterRequested, {
    tenantId: T, profileId: "p-gap", applicationId: dedupeKey, userEmail: email, gapLetter: { sendGapLetter: true, dedupeKey },
  }))();
  return { ch, calls, email: outboundByKey(`${dedupeKey}:email`), letter: outboundByKey(`${dedupeKey}:letter`) };
}
test("3 gap letter: blocked -> letter stored, email skipped/recipient_not_allowlisted, no SES call, no retry", async () => {
  const r = await gapLetter(BLOCKED);
  assert.equal(r.calls.length, 0);
  noRetry(r.ch);
  assert.equal(r.letter.status, "sent"); // letter channel = generated + stored, not email
  assert.equal(r.email.status, "skipped");
  assert.equal(r.email.error, "recipient_not_allowlisted");
  assert.equal(r.email.providerMessageId, null);
});
test("3 gap letter: allowed -> SES called once with attachment, email recorded sent", async () => {
  const r = await gapLetter(ALLOWED);
  assert.equal(r.calls.length, 1);
  assert.ok(r.calls[0].Content.Raw, "raw MIME with attachment");
  noRetry(r.ch);
  assert.equal(r.email.status, "sent");
  assert.match(r.email.providerMessageId, /^fake-ses-/);
});

// ---------- 4. undergraduate graduation ----------
async function graduation(email) {
  const dedupeKey = uniq("ugrad");
  const profileId = uniq("p-ugrad");
  profilesById[profileId] = { _id: profileId, contactInfo: { preferredEmail: email } };
  const before = published.length;
  const { out: ch, calls } = await sesDelta(() => deliver("members.undergraduate.graduation.comms.requested.v1", handleUndergraduateGraduationCommsRequested, {
    tenantId: T, profileId, subscriptionId: dedupeKey, userId: "u-ugrad", dedupeKey,
  }))();
  const emailNote = published.slice(before).find((p) => p.data?.metadata?.channel === "email");
  return { ch, calls, email: outboundByKey(`${dedupeKey}:email`), emailNote };
}
test("4 graduation: blocked -> email skipped/recipient_not_allowlisted, in-app copy says emailStatus skipped, no retry", async () => {
  const r = await graduation(BLOCKED);
  assert.equal(r.calls.length, 0);
  noRetry(r.ch);
  assert.equal(r.email.status, "skipped");
  assert.equal(r.email.error, "recipient_not_allowlisted");
  assert.equal(r.emailNote.data.metadata.emailStatus, "skipped");
});
test("4 graduation: allowed -> SES called once, email sent, in-app copy says emailStatus sent", async () => {
  const r = await graduation(ALLOWED);
  assert.equal(r.calls.length, 1);
  noRetry(r.ch);
  assert.equal(r.email.status, "sent");
  assert.equal(r.emailNote.data.metadata.emailStatus, "sent");
});

// ---------- 5. campaign engine ----------
test("5 campaign engine: blocked recipient -> suppressed (not retried, not counted sent); allowed -> sent once", async () => {
  campaigns.store.push({ _id: CAMPAIGN, tenantId: T, name: "c", status: "scheduled", emailTemplateId: EMAIL_TPL, audienceProfileIds: [], stats: {} });
  profilesById.m1 = { _id: "m1", contactInfo: { preferredEmail: BLOCKED }, preferences: { emailConsent: true } };
  profilesById.m2 = { _id: "m2", contactInfo: { preferredEmail: ALLOWED }, preferences: { emailConsent: true } };
  recipients.store.push(
    { _id: "r1", campaignId: CAMPAIGN, tenantId: T, memberId: "m1", email: BLOCKED, status: "pending", retryCount: 0 },
    { _id: "r2", campaignId: CAMPAIGN, tenantId: T, memberId: "m2", email: ALLOWED, status: "pending", retryCount: 0 },
  );
  const { calls } = await sesDelta(() => runCampaignSend(CAMPAIGN, null, "actor"))();
  assert.deepEqual(calls.map((c) => c.Destination.ToAddresses[0]), [ALLOWED], "exactly one SES call, to the allowed recipient");
  const r1 = recipients.store.find((d) => d._id === "r1");
  const r2 = recipients.store.find((d) => d._id === "r2");
  assert.equal(r1.status, "suppressed");
  assert.equal(r1.errorMessage, "recipient_not_allowlisted");
  assert.equal(r1.retryCount, 0);
  assert.equal(r1.sentAt, undefined);
  assert.equal(r2.status, "sent");
  const c = campaigns.store.find((d) => d._id === CAMPAIGN);
  assert.equal(c.stats.sent, 1);
  assert.equal(c.stats.failed, undefined);
});

// ---------- 6 + 7. campaign test-email endpoints (CRM shows "Test email sent" on any 2xx) ----------
async function callCtrl(fn, req) {
  const res = mkRes();
  let nextErr = null;
  const before = sesCalls.length;
  await fn(req, res, (e) => { nextErr = e; });
  return { res, nextErr, calls: sesCalls.slice(before) };
}
const ctrlReq = (extra) => ({ userId: "u1", tenantId: T, headers: {}, params: {}, body: {}, ...extra });
test("6 campaign test-email: blocked -> 422 'not sent', no SES call; allowed -> 200, SES once", async () => {
  profilesById.p6 = { _id: "p6", contactInfo: { preferredEmail: "x@example.org" } };
  campaigns.store.push({ _id: "c00000000000000000000006", tenantId: T, emailTemplateId: EMAIL_TPL, audienceProfileIds: ["p6"] });
  const req = (to) => ctrlReq({ params: { id: "c00000000000000000000006" }, body: { toEmail: to, profileId: "p6" } });
  const blocked = await callCtrl(campaignCtrl.postCampaignTestEmail, req(BLOCKED));
  assert.equal(blocked.nextErr, null);
  assert.equal(blocked.calls.length, 0);
  assert.equal(blocked.res.statusCode, 422);
  assert.match(blocked.res.body.message, /not sent: recipient is not on the UAT email allowlist/);
  const allowed = await callCtrl(campaignCtrl.postCampaignTestEmail, req(ALLOWED));
  assert.equal(allowed.res.statusCode, 200);
  assert.equal(allowed.calls.length, 1);
});
test("7 draft test-email: blocked -> 422 'not sent', no SES call; allowed -> 200 'Test email sent', SES once", async () => {
  profilesById.a0000000000000000000000f = { _id: "a0000000000000000000000f", contactInfo: { preferredEmail: "x@example.org" } };
  const req = (to) => ctrlReq({ body: { emailTemplateId: EMAIL_TPL, profileId: "a0000000000000000000000f", toEmail: to } });
  const blocked = await callCtrl(campaignCtrl.postDraftTestEmail, req(BLOCKED));
  assert.equal(blocked.nextErr, null);
  assert.equal(blocked.calls.length, 0);
  assert.equal(blocked.res.statusCode, 422);
  assert.notEqual(blocked.res.body.message, "Test email sent");
  const allowed = await callCtrl(campaignCtrl.postDraftTestEmail, req(ALLOWED));
  assert.equal(allowed.res.statusCode, 200);
  assert.equal(allowed.res.body.message, "Test email sent");
  assert.equal(allowed.calls.length, 1);
});

// ---------- 8. certificate email (internal letter route) ----------
async function certificate(email) {
  const memberId = "a00000000000000000000" + String(100 + seq).slice(-3);
  profilesById[memberId] = { _id: memberId, contactInfo: { preferredEmail: email } };
  const registrationId = uniq("cert");
  const headers = { "x-internal-request": "true", "x-tenant-id": T };
  const req = { headers, get: (h) => headers[h.toLowerCase()], body: { memberId, templateId: LETTER_TPL, registrationId, deliver: { email: true } } };
  const r = await callCtrl(letterCtrl.generateLetterInternal, req);
  return { ...r, rec: outboundByKey(`certificate-issuance:${registrationId}`) };
}
test("8 certificate: blocked -> 201 with 'not emailed' warning, outbound skipped, no SES call", async () => {
  const r = await certificate(BLOCKED);
  assert.equal(r.nextErr, null);
  assert.equal(r.calls.length, 0);
  assert.equal(r.res.statusCode, 201);
  assert.match(r.res.body.data.warning, /not emailed: recipient is not on the UAT email allowlist/);
  assert.equal(r.rec.status, "skipped");
  assert.equal(r.rec.error, "recipient_not_allowlisted");
});
test("8 certificate: allowed -> 201 without warning, outbound sent, SES once", async () => {
  const r = await certificate(ALLOWED);
  assert.equal(r.calls.length, 1);
  assert.equal(r.res.statusCode, 201);
  assert.equal(r.res.body.data.warning, undefined);
  assert.equal(r.rec.status, "sent");
});

// ---------- 9. application payment link (added on develop after the UAT branch; listener re-throws on error) ----------
async function paymentLink(email) {
  const applicationId = uniq("app");
  const dedupeKey = `link:${T}:${applicationId}:v1:email:1`;
  const { out: ch, calls } = await sesDelta(() => deliver(PAYMENT_LINK_KEY, handlePaymentLinkEmailRequested, {
    applicationId, linkVersion: 1, dedupeKey,
    recipient: { email, name: "A" },
    checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_abc",
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    amount: 29900, currency: "eur", paymentOption: "FULL",
  }, { tenantId: T }))();
  return { ch, calls, rec: outboundByKey(`application_payment_link:${dedupeKey}`) };
}
test("9 payment link: blocked -> skipped/recipient_not_allowlisted, no SES call, acked, no retry", async () => {
  const { ch, calls, rec } = await paymentLink(BLOCKED);
  assert.equal(calls.length, 0);
  noRetry(ch);
  assert.equal(rec.status, "skipped");
  assert.equal(rec.error, "recipient_not_allowlisted");
  assert.equal(rec.providerMessageId, null);
});
test("9 payment link: allowed -> SES called once, recorded sent with provider id", async () => {
  const { ch, calls, rec } = await paymentLink(ALLOWED);
  assert.deepEqual(calls.map((c) => c.Destination.ToAddresses[0]), [ALLOWED]);
  noRetry(ch);
  assert.equal(rec.status, "sent");
  assert.ok(rec.providerMessageId);
});

// ---------- empty UAT allowlist: every outbound email blocked ----------
test("empty UAT allowlist: all 9 callers send nothing and record nothing as sent", async () => {
  const saved = process.env.EMAIL_RECIPIENT_ALLOWLIST;
  process.env.EMAIL_RECIPIENT_ALLOWLIST = "";
  try {
    const before = sesCalls.length;
    const sentBefore = outbound.store.filter((d) => d.status === "sent" && d.channel === "email").length;
    const e1 = await eventRegistration(ALLOWED); noRetry(e1.ch); assert.equal(e1.rec.status, "skipped");
    const e2 = await issueDueDate(ALLOWED); noRetry(e2.ch); assert.equal(e2.rec.status, "skipped");
    const e3 = await gapLetter(ALLOWED); noRetry(e3.ch); assert.equal(e3.email.status, "skipped");
    const e4 = await graduation(ALLOWED); noRetry(e4.ch); assert.equal(e4.email.status, "skipped");
    const cid = "c000000000000000000000e5";
    campaigns.store.push({ _id: cid, tenantId: T, name: "c", status: "scheduled", emailTemplateId: EMAIL_TPL, audienceProfileIds: [], stats: {} });
    recipients.store.push({ _id: "re5", campaignId: cid, tenantId: T, memberId: "m2", email: ALLOWED, status: "pending", retryCount: 0 });
    await runCampaignSend(cid, null, "actor");
    assert.equal(recipients.store.find((d) => d._id === "re5").status, "suppressed");
    campaigns.store.push({ _id: "c000000000000000000000e6", tenantId: T, emailTemplateId: EMAIL_TPL, audienceProfileIds: ["p6"] });
    const e6 = await callCtrl(campaignCtrl.postCampaignTestEmail, ctrlReq({ params: { id: "c000000000000000000000e6" }, body: { toEmail: ALLOWED, profileId: "p6" } }));
    assert.equal(e6.res.statusCode, 422);
    const e7 = await callCtrl(campaignCtrl.postDraftTestEmail, ctrlReq({ body: { emailTemplateId: EMAIL_TPL, profileId: "a0000000000000000000000f", toEmail: ALLOWED } }));
    assert.equal(e7.res.statusCode, 422);
    const e8 = await certificate(ALLOWED); assert.equal(e8.rec.status, "skipped");
    const e9 = await paymentLink(ALLOWED); noRetry(e9.ch); assert.equal(e9.rec.status, "skipped");
    assert.equal(sesCalls.length - before, 0, "no SES call from any caller");
    assert.equal(outbound.store.filter((d) => d.status === "sent" && d.channel === "email").length, sentBefore, "no new email recorded as sent");
  } finally {
    process.env.EMAIL_RECIPIENT_ALLOWLIST = saved;
  }
});

test("all SES traffic in this file went only to the allowlisted test address", () => {
  assert.ok(sesCalls.length > 0);
  assert.deepEqual([...new Set(sesSentTo())], [ALLOWED]);
});
