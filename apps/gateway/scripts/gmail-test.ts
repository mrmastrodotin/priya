import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { gmail_v1 } from "googleapis/build/src/apis/gmail/v1.js";
import { EmailRateLimiter, plainTextBody, rfc2822, searchEmails, sendEmail, validateEmail } from "../src/gmail/tools.js";
import { authorizedUser, checkGmailScopes, GMAIL_SCOPES, saveAuthorizedUser } from "../src/gmail/auth.js";
import { ActionConfirmations } from "../src/confirmations.js";
import { parseToolCall, registerTool, runTool } from "../src/tools/registry.js";

const fake = (messages: Record<string, unknown>): gmail_v1.Gmail => ({ users: { messages } }) as unknown as gmail_v1.Gmail;
const encoded = (text: string): string => Buffer.from(text).toString("base64url");

test("Gmail scopes are readonly/send only; token writes retain refresh payload and restrictive files", async () => {
  assert.deepEqual(GMAIL_SCOPES, ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"]);
  assert.doesNotThrow(() => checkGmailScopes(GMAIL_SCOPES));
  assert.throws(() => checkGmailScopes([GMAIL_SCOPES[0]]), /cached grants/);
  assert.throws(() => checkGmailScopes([...GMAIL_SCOPES, "https://mail.google.com/"]), /cached grants/);
  assert.throws(() => authorizedUser({ type: "service_account" }));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "priya-gmail-auth-test-"));
  const token = path.join(directory, "token.json");
  const credential = authorizedUser({ type: "authorized_user", client_id: randomBytes(24).toString("hex"),
    client_secret: randomBytes(24).toString("hex"), refresh_token: randomBytes(32).toString("hex"), token_uri: "http://127.0.0.1/private" });
  try {
    await saveAuthorizedUser(token, credential);
    const saved = JSON.parse(await fs.readFile(token, "utf8"));
    assert.deepEqual(saved, credential); assert.equal("token_uri" in saved, false);
    assert.deepEqual(await fs.readdir(directory), ["token.json"]);
    await fs.writeFile(token + ".lock", "fixture lock", { flag: "wx" });
    await assert.rejects(saveAuthorizedUser(token, credential), /another process/);
    assert.deepEqual(JSON.parse(await fs.readFile(token, "utf8")), credential);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("recursive text/plain decode, attachment text, binary skip and final cap", async () => {
  let requested = 0;
  const gmail = fake({ attachments: { get: async () => { requested++; return { data: { data: encoded("attachment plain text") } }; } } });
  const body = await plainTextBody(gmail, "fixture", { mimeType: "multipart/mixed", parts: [
    { mimeType: "text/plain", body: { data: encoded("Hello తెలుగు") } },
    { mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: encoded("<script>bad</script>") } },
      { mimeType: "text/plain", body: { attachmentId: "inline-text", size: 100 } }] },
    { mimeType: "text/plain", filename: "private-attachment.txt", body: { data: encoded("not context") } },
  ] });
  assert.equal(body, "Hello తెలుగు\nattachment plain text"); assert.equal(requested, 1);
  assert.equal((await plainTextBody(gmail, "fixture", { mimeType: "text/plain", body: { data: encoded("x".repeat(10000)) } })).length, 3000);
});

test("search list/full detail parameters and requested shape", async () => {
  let listed = false;
  const gmail = fake({ list: async (args: any) => { assert.equal(args.q, "is:unread"); assert.equal(args.maxResults, 1); listed = true; return { data: { messages: [{ id: "fixture-id" }] } }; },
    get: async (args: any) => { assert.equal(args.format, "full"); return { data: { threadId: "fixture-thread", snippet: "preview", payload: {
      mimeType: "text/plain", body: { data: encoded("safe fixture body") }, headers: [
        { name: "From", value: "sender@example.invalid" }, { name: "Subject", value: "Fixture" }, { name: "Message-ID", value: "<fixture@example.invalid>" }] } } }; } });
  const emails = await searchEmails("is:unread", 1, async () => gmail);
  assert.equal(listed, true); assert.deepEqual(emails, [{ id: "fixture-id", threadId: "fixture-thread", snippet: "preview", from: "sender@example.invalid", subject: "Fixture", messageIdHeader: "<fixture@example.invalid>", body: "safe fixture body" }]);
  await assert.rejects(searchEmails("", 1, async () => gmail)); await assert.rejects(searchEmails("all", 21, async () => gmail));
});

test("RFC UTF8 message/thread headers are correct and header injection rejected", () => {
  const message = rfc2822({ to: "owner@example.invalid", subject: "తెలుగు report", body: "Hello\nతెలుగు", inReplyTo: "<fixture@example.invalid>" });
  assert.match(message, /Subject: =\?UTF-8\?B\?/); assert.match(message, /In-Reply-To: <fixture@example.invalid>\r\nReferences: <fixture@example.invalid>/);
  const body = message.split("\r\n\r\n")[1]; assert.equal(Buffer.from(body.replace(/\r\n/g, ""), "base64").toString(), "Hello\r\nతెలుగు");
  for (const bad of [{ to: "owner@example.invalid\r\nBcc: other@example.invalid", subject: "fine", body: "fine" },
    { to: "owner@example.invalid", subject: "hello\nBcc: x", body: "fine" },
    { to: "owner@example.invalid", subject: "fine", body: "fine", inReplyTo: "<foo>\r\nBcc:x" }]) assert.throws(() => validateEmail(bad));
});

test("send uses base64url/thread ID, concurrent hourly limiter and no ambiguous retry", async () => {
  let sent = 0;
  const gmail = fake({ send: async (args: any, options: any) => {
    sent++; assert.equal(args.requestBody.threadId, "thread_1"); assert.equal(options.retry, false);
    assert.doesNotMatch(args.requestBody.raw, /[+/=]/); return { data: { id: "sent-fixture", threadId: "thread_1" } };
  } });
  const input = { to: "owner@example.invalid", subject: "Fixture", body: "body", threadId: "thread_1" };
  let now = 10000000; const limiter = new EmailRateLimiter(() => now);
  const results = await Promise.allSettled(Array.from({ length: 11 }, () => sendEmail(input, async () => gmail, limiter)));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 10); assert.equal(sent, 10);
  now += 3600001; await sendEmail(input, async () => gmail, limiter); assert.equal(sent, 11);
  let attempts = 0;
  const failing = fake({ send: async () => { attempts++; throw new Error("network fixture"); } });
  await assert.rejects(sendEmail(input, async () => failing, new EmailRateLimiter()), /unknown/); assert.equal(attempts, 1);
});

test("send approvals expire, bind to session, consume once before await and clear releases", async () => {
  let count = 0; let released = 0; let now = 1000;
  const first = new ActionConfirmations(() => now, 100); const other = new ActionConfirmations(() => now, 100);
  const preview = first.propose("sendEmail", { preview: "fixture exact content", execute: async () => { count++; return "accepted"; }, release: () => { released++; } });
  await assert.rejects(other.confirm(preview.id)); assert.equal(count, 0);
  assert.equal(await first.confirm(preview.id), "accepted"); await assert.rejects(first.confirm(preview.id)); assert.equal(count, 1); assert.equal(released, 1);
  const expired = first.propose("sendEmail", { preview: "expiry", execute: async () => "not called", release: () => { released++; } });
  now += 101; await assert.rejects(first.confirm(expired.id)); assert.equal(released, 2);
  first.propose("sendEmail", { preview: "cancel", execute: async () => "not called", release: () => { released++; } }); first.clear(); assert.equal(released, 3);
});

test("tool parser ignores examples/multiple/malformed markers and direct send refuses", async () => {
  assert.deepEqual(parseToolCall('Ready\n[TOOL: sendEmail {"body":"a {nested} b"}]'), { name: "sendEmail", args: { body: "a {nested} b" } });
  for (const text of ['```\n[TOOL: sendEmail {}]\n```', '[TOOL: sendEmail {bad}]', '[TOOL: sendEmail {}]\nmore', '[TOOL: sendEmail {}]\n[TOOL: sendEmail {}]']) assert.equal(parseToolCall(text), null);
  let count = 0;
  registerTool({ name: "fixtureConfirm", description: "fixture", argsSchema: "{}", run: async () => { count++; return "bad"; }, prepare: async () => ({ preview: "fixture", execute: async () => "ok" }) });
  assert.match(await runTool("fixtureConfirm", {}), /Approval required/); assert.equal(count, 0);
});
