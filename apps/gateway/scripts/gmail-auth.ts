import { authorizeGmail } from "../src/gmail/auth.js";
import { searchEmails } from "../src/gmail/tools.js";

try {
  await authorizeGmail({ interactive: true, reauthorize: process.argv.includes("--reauthorize") });
  const messages = await searchEmails("is:unread", 1);
  // Do not dump private message bodies, refresh tokens or account addresses.
  console.log(`Gmail authorized. Unread test query succeeded (${messages.length} result, max 1).`);
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
