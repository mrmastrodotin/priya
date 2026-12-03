import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { authenticate } from "@google-cloud/local-auth";
import { google } from "googleapis";
import type { gmail_v1 } from "googleapis/build/src/apis/gmail/v1.js";
import { config } from "../config.js";

export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
];
interface AuthorizedUser {
  type: "authorized_user";
  client_id: string;
  client_secret: string;
  refresh_token: string;
}
function secret(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 8192) {
    throw new Error(`Gmail authorization has no valid ${field}; rerun gmail:auth`);
  }
  return value;
}
/** Copy only known fields: downloaded JSON cannot override token URLs/endpoints. */
export function authorizedUser(input: unknown): AuthorizedUser {
  if (!input || typeof input !== "object" || (input as { type?: unknown }).type !== "authorized_user") {
    throw new Error("Gmail token must be an authorized_user payload");
  }
  const data = input as Record<string, unknown>;
  return { type: "authorized_user", client_id: secret(data.client_id, "client_id"),
    client_secret: secret(data.client_secret, "client_secret"), refresh_token: secret(data.refresh_token, "refresh_token") };
}

export async function saveAuthorizedUser(file: string, payload: AuthorizedUser): Promise<void> {
  const safe = authorizedUser(payload);
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true });
  const lock = file + ".lock";
  const handle = await fs.open(lock, "wx", 0o600).catch(() => { throw new Error("Gmail token is being updated by another process; retry after it completes"); });
  const temporary = path.join(directory, `.gmail-token-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, JSON.stringify(safe), { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, file);
    await fs.chmod(file, 0o600);
  } finally {
    await fs.rm(temporary, { force: true });
    await handle.close();
    await fs.rm(lock, { force: true });
  }
}

async function cachedCredentials(): Promise<AuthorizedUser | null> {
  try {
    const info = await fs.lstat(config.gmailTokenPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 32768) throw new Error("Invalid Gmail token file");
    return authorizedUser(JSON.parse(await fs.readFile(config.gmailTokenPath, "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Gmail token file is invalid or unreadable; inspect it locally and rerun gmail:auth");
  }
}

export function checkGmailScopes(scopes: string[]): void {
  const granted = new Set(scopes);
  if (GMAIL_SCOPES.some((scope) => !granted.has(scope)) || [...granted].some((scope) => !GMAIL_SCOPES.includes(scope))) {
    throw new Error("Gmail cached grants do not match readonly/send scopes. Revoke this app's old grant in your Google account, then run gmail:auth -- --reauthorize locally.");
  }
}

let initialized: Promise<gmail_v1.Gmail> | null = null;
export async function authorizeGmail(options: { interactive?: boolean; reauthorize?: boolean } = {}): Promise<void> {
  const cached = await cachedCredentials();
  if (cached && !options.reauthorize) return;
  if (!options.interactive) throw new Error("Gmail is not authorized. Place credentials.json in the project root and run npm --prefix apps/gateway run gmail:auth");
  const info = await fs.lstat(config.gmailCredentialsPath).catch(() => { throw new Error("Missing project-root credentials.json; download Desktop OAuth client credentials from Google Cloud Console"); });
  if (!info.isFile() || info.isSymbolicLink() || info.size > 65536) throw new Error("Invalid OAuth credentials file");
  const input = JSON.parse(await fs.readFile(config.gmailCredentialsPath, "utf8")) as { installed?: Record<string, unknown> };
  const installed = input.installed;
  if (!installed) throw new Error("Gmail local OAuth requires Desktop client credentials (installed), not a service account");
  const clientId = secret(installed.client_id, "client_id");
  const clientSecret = secret(installed.client_secret, "client_secret");
  if (installed.auth_uri !== "https://accounts.google.com/o/oauth2/auth" || installed.token_uri !== "https://oauth2.googleapis.com/token") {
    throw new Error("OAuth credential endpoints are not the official Google endpoints");
  }
  // Only the explicit CLI invokes a browser; the agent never initiates consent.
  const client = await authenticate({ keyfilePath: config.gmailCredentialsPath, scopes: GMAIL_SCOPES });
  await saveAuthorizedUser(config.gmailTokenPath, {
    type: "authorized_user", client_id: clientId, client_secret: clientSecret,
    refresh_token: secret(client.credentials.refresh_token, "refresh_token"),
  });
  initialized = null;
}

/** Cached authorization only. OAuth consent is not approval to send an email. */
export function getGmailClient(): Promise<gmail_v1.Gmail> {
  if (initialized) return initialized;
  initialized = (async () => {
    const credentials = await cachedCredentials();
    if (!credentials) throw new Error("Gmail is not authorized; run gmail:auth locally first");
    const auth = google.auth.fromJSON(credentials);
    if (!(auth instanceof google.auth.OAuth2)) throw new Error("Cached Gmail credentials are not an OAuth user client");
    const access = await auth.getAccessToken();
    if (!access.token) throw new Error("Gmail could not obtain an access token; rerun gmail:auth locally");
    const grants = await auth.getTokenInfo(access.token);
    checkGmailScopes(grants.scopes);
    // The SDK refreshes access tokens in memory. Never replace a refresh token
    // with an access-token-only response or persist access tokens in model state.
    return google.gmail({ version: "v1", auth });
  })().catch((error) => { initialized = null; throw error; });
  return initialized;
}
