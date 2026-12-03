# 16 · Gmail and WhatsApp Self-Chat Integration

## Status

Implemented and offline-tested. **No Gmail account authorized, WhatsApp account paired, live mail read, or real messages/files sent by implementation tests.** The owner must perform the explicit account setup below.

Priya remains local for reasoning, OCR, speech recognition and memory. Gmail and WhatsApp are intentional cloud/account connections: requests, mail and WhatsApp replies leave the laptop. A WhatsApp reply can include recalled owner knowledge. Enable only when that is acceptable.

Baileys is **unofficial WhatsApp Web automation**, not the official Business Cloud API. Linking can violate provider terms or cause account restrictions. The owner explicitly selected this self-chat approach; it does not guarantee account safety or continued protocol compatibility.

## Gmail setup

1. In Google Cloud Console, enable Gmail API, configure OAuth consent, and create a **Desktop app OAuth client**. If in testing mode, add your Gmail address as a test user. Testing-mode refresh tokens may expire according to Google's policies.
2. Save the downloaded client file as **`D:/priya/credentials.json`**. Do not paste its contents into chat or commit it.
3. From `D:/priya`:

   ```bash
   npm --prefix apps/gateway run gmail:auth
   ```

   This is the only automatic browser-consent entry point. It uses `@google-cloud/local-auth`, then runs `is:unread` with max 1. It prints the count, not message bodies or tokens.
4. Set `GMAIL_ENABLED=true` in project-root `.env` and start/restart your gateway normally.

The user-supplied duplicate `https://googleapis.com` URLs were not valid scopes. The narrow actual scopes are:

- `https://www.googleapis.com/auth/gmail.readonly`
- `https://www.googleapis.com/auth/gmail.send`

Cached `authorized_user` refresh credentials live at root `token.json`; paths are resolved from the project root, not the gateway shell directory. They use `google.auth.fromJSON()`. Access refresh occurs in the SDK; access-token-only responses never replace the saved refresh token. Default auth has no unsolicited browser flow. Actual cached grants must match these scopes. For old, revoked or differently scoped authorization, revoke the old grant in your Google account and run:

```bash
npm --prefix apps/gateway run gmail:auth -- --reauthorize
```

Keep `credentials.json`, `token.json`, lock/temp files and any custom secret paths private. Atomic writes and restrictive POSIX modes are used; Windows ACL protections must be verified locally. These secret files are excluded from source control, not guaranteed erased or encrypted by the program.

### Gmail tools

- `searchEmails({query,maxResults?})` retrieves up to 20 messages, full details in batches of four, inline/attachment-backed `text/plain`, and requested headers. Bodies are base64url-decoded and truncated to 3000 characters. Binary attachments/HTML are not extracted as instructions.
- `sendEmail({to,subject,body,threadId?,inReplyTo?})` prepares a preview. The exact recipient/subject/body must be approved before sending. Plain mailbox recipients, CR/LF checks, UTF-8 MIME encoding, reply headers and base64url raw-message serialization are enforced.
- Maximum **10 email send attempts per hour**, in memory for this process. Restart resets this safeguard; it is not a provider quota or durable idempotency guarantee.
- Sends have no automatic retries. A timeout or missing response is **unknown outcome**: inspect Gmail Sent before attempting another action. SDK acceptance does not prove delivery.

Browser approval is a dedicated action button bound to one connection-owned UUID. Reset/disconnect/expiry/replay cancels or rejects it. File/email content and model output cannot invent a valid approval. Consent to OAuth is not permission to send arbitrary email.

## WhatsApp self-chat setup

1. Configure your exact self-chat JID in project-root `.env`:

   ```dotenv
   WHATSAPP_BRIDGE_ENABLED=false
   MY_WHATSAPP_JID=<your-country-code-number>@s.whatsapp.net
   WHATSAPP_TRANSCRIPTION_PROVIDER=local
   ```

   This is not a secret token, but do not publish your private number. PN/LID aliases are accepted only when verified against the authenticated account or its trusted SDK mapping. An arbitrary alternate received JID never grants access.
2. Stop the gateway during first pairing. In your own interactive terminal:

   ```bash
   npm --prefix apps/gateway run whatsapp:connect
   ```

   Scan the terminal QR using WhatsApp Linked Devices. This command pairs only; it does not infer or reply to incoming messages. QR codes/auth state must not be shared.
3. Once identity is verified, set `WHATSAPP_BRIDGE_ENABLED=true` and start the gateway normally. Default auth state is `data/whatsapp-auth`; default transport journal is `data/whatsapp-bridge.db`.
4. Message yourself in WhatsApp. Only live `notify` messages authored by your own account (`fromMe`) in its verified self-chat enter the agent. Other contacts, groups, broadcast/status, history sync, protocol edits and ambiguous messages are ignored.

The bridge calls the same local prompt/recall builder as the browser, with separate working conversation state. It does not connect to the unauthenticated browser WebSocket or publish/tunnel port 3000. Automatic self-chat replies are the explicitly enabled channel behavior; other sensitive actions still need approval. No browser reminder/voice broadcasts are forwarded as WhatsApp messages.

### Incoming files

Supported inputs include text/code/CSV/JSON/Markdown, PDFs, images, and supported audio containers. Files are saved, **never executed or automatically unpacked**.

```text
whatsapp_media/download-<UUID>/<timestamp>_<sanitized-original-name>
```

A sender's declared length and actual download are capped (25 MiB maximum). Baileys 7rc14 ignores several normal fetch options, so a bounded Undici transport checks exact provider URLs, public DNS/IP destinations, redirects, response compression, deadlines and bytes before delivering ciphertext to the SDK's buffer decryptor. Size and errors are checked again after download. Arbitrary URLs in messages cannot become downloads.

Extraction:

- Text/code/CSV/JSON/Markdown: strict UTF-8 read, never executable input; bounded context with full saved path and truncation notice.
- PDF: installed **pdf-parse v2** `PDFParse.getText()` with `destroy()` in `finally`. Textless PDFs use the existing local MarkItDown/MiniCPM pipeline. Legacy `@types/pdf-parse` v1 is installed as requested but is not used to force an obsolete call signature.
- Images: structured binary/base64 is retained, but the current Gemma GGUF is text-only. **MiniCPM OCR** supplies unverified text context; images are not silently sent to the text-only reasoning model.
- Audio/voice notes: local Whisper at the configured loopback voice service. Failure preserves the saved path and returns a warning. An `OPENAI_API_KEY` does **not** activate cloud transcription. Cloud audio transcription was deliberately not added by this local-first implementation.
- Captions are separated from file context. The extracted file context is capped at 12,000 characters including path/warnings, and may be shortened further for the configured model window. The full file remains on disk.

Temporary media is not automatically long-term knowledge. Send `import this file` or `remember this document` to import the most recent supported file into the existing document/embedding pipeline. It uses a capped validated read from the media root and retains a separate permanent library copy. Follow-ups about the previous file can reuse its bounded context while the temporary attachment remains eligible. `reset` clears that pointer.

### Sending files back

`sendWhatsAppFile({filePath,caption?})` prepares an exact preview (path, size, MIME, SHA256, caption). Default allowed roots:

- `whatsapp_media/`
- `data/exports/`

It cannot read arbitrary laptop/repository paths or credentials/auth/token/key files. Links/reparse escapes/hardlinks/nonregular/oversized files are rejected. The bytes are snapshotted; changed content invalidates approval. Send paths are absolute; ask Priya to work in the approved export folder.

In self-chat, approve only a preview you recognize using its exact command:

```text
confirm send <preview-UUID>
```

Approval expires after five minutes and is consumed before the external request. Too-long previews are rejected rather than silently truncated into an unreviewable action. Disconnect/reset cancels pending approvals. Images use image payloads; supported audio uses regular audio, otherwise documents. Audio with caption is sent as a document because the SDK's audio payload does not carry that caption. The current tool does **not** claim arbitrary audio files are compatible push-to-talk voice notes.

All outgoing IDs are pre-reserved and stored to suppress echoes, including attachment sends. The transport journal retains at most 30 days / 20,000 IDs; older replays can be accepted. Interrupted sends/inference are ambiguous and are not automatically retried. Outgoing queue and a 60-attempt/hour process safeguard bound loops; these are not exactly-once delivery guarantees.

### Cleanup

At startup and hourly while the bridge is enabled, cleanup removes owned regular files older than 24 hours only inside the UUID download directories. It never follows links or deletes arbitrary root files. Processing/pending-approved files are protected; expiry releases protected snapshots. Permanent imported documents are independent of cleanup. WhatsApp/Meta can retain their own copies; local deletion is not cloud deletion.

## Verification

```bash
npm --prefix apps/gateway run messaging:test
npm --prefix apps/gateway run memory-test
npm --prefix apps/gateway run rich-test
npm --prefix apps/gateway run check:ui
```

Messaging tests observed: Gmail 7, self-chat bridge 14, media 13, shared channel 3. Tests use synthetic tokens/temporary files, mock sockets and mock SDK/model responses. They do not authorize, pair, read real Gmail or send messages. Existing memory and rich UI tests passed after integration. Messaging-module TypeScript and UI checks passed. **At the final full-workspace check, concurrent lifecycle work was incomplete:** `closeMcpServers` was referenced but not exported, `LiveStore.close` was missing, and `startLivePulls` still returned void rather than a stop callback. These are outside the Gmail/media implementation; the overall gateway compilation cannot be called clean until that concurrent work completes.

Dependency audit after installing the requested SDKs reports two moderate transitive issues (`gaxios` -> `uuid`, GHSA-w5hq-g745-h8pq), no high/critical issues. No automatic project-wide audit fix was applied. Baileys is release-candidate `7.0.0-rc14`; protocol/version compatibility remains a live setup check.

## Remaining live checks

- Google consent/scopes/token refresh and a real unread search require the owner's own credentials and browser flow.
- WhatsApp account pairing, media download compatibility and actual self-chat send acceptance require explicit owner testing.
- Dense/degraded/multilingual OCR, voice-note accuracy and provider delivery are not certified by offline fixtures.
- Windows private-key/token ACLs and custom secret locations should be reviewed locally.
- Concurrent tool modules are separate work; do not present new terminal/computer tools as approved by this messaging feature.
