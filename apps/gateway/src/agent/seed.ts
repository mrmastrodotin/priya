import type { MemoryStore } from "../memory.js";

/** Hand-verified templates proven against this exact tool surface. Learned
 * strategies (Phase 3) join these; owners correct or delete any of them. */
const SEEDS: Array<{ trigger: string; body: string; category: string }> = [
  { category: "coding", trigger: "fix build, compile or test errors",
    body: "1) runPowerShell the exact build/test command once and read the FIRST error only. 2) readFileContent the named file around that error. 3) patchFile with a targetBlock that matches exactly once. 4) rerun the same command. 5) If the same error repeats after one fix attempt, stop and report what you saw instead of guessing." },
  { category: "coding", trigger: "surgically edit or refactor a code or text file",
    body: "1) readFileContent the target first. 2) patchFile with targetBlock matching exactly once; use writeOrEditFile only to create a new file. 3) readFileContent again to verify the edit. Never write a file you have not read, and never overwrite wholesale when a patch would do." },
  { category: "documents", trigger: "save, export or draft a document or report",
    body: "1) create_doc with a clear title and the full markdown content (it never overwrites existing files). 2) Only offer sendWhatsAppFile if the owner explicitly asked for the file on WhatsApp; that send needs their YES." },
  { category: "desktop", trigger: "open and operate a Windows desktop application",
    body: "1) openApplication for the app or URL. 2) mcp.computer.computer get_screenshot and wait for the local visual observation. 3) One input per screenshot; re-screenshot after every input since the screen changed. 4) Never type credentials into any window. Pause for owner YES before any send/submit button. If the screen does not change as expected, say so instead of clicking again." },
  { category: "messaging", trigger: "send a WhatsApp message, notification or file to the owner",
    body: "1) notifyMeOnWhatsApp with the final agreed text; sendWhatsAppFile with the prepared file. 2) Both are risky sends: they wait for the owner's direct YES. 3) The tool result is the only delivery authority; never re-send on uncertainty." },
  { category: "files", trigger: "organize, copy, move or clean up files",
    body: "1) searchFiles or listDirectory to enumerate what exists first. 2) copyOrMoveFile one file per step with the operation set explicitly. 3) listDirectory to verify each move. 4) Report partial failures honestly; never retry a move whose outcome is unclear." },
  { category: "research", trigger: "research a topic or answer from external knowledge",
    body: "1) Prefer search_memory and the owner's library first; cite what exists. 2) Fresh web research is the owner typing: research <topic> in chat is the single internet touch; say so instead of browsing. 3) Summarize with the sources shown in the tool result only." },
  { category: "diagnosis", trigger: "diagnose why something failed or behaves oddly",
    body: "1) Gather evidence first: readFileContent the relevant files, listDirectory the paths. 2) Form ONE hypothesis. 3) Test it with the smallest read or command. 4) Report evidence and the exact failing step, not guesses; one fix per attempt." },
];

export function seedStrategies(memory: MemoryStore, log: (message: string) => void): number {
  if (memory.countStrategies("seed") > 0) return 0;
  let added = 0;
  for (const seed of SEEDS) {
    try { memory.addStrategy({ ...seed, source: "seed" }); added++; }
    catch (error) { log(`strategy seed failed: ${(error as Error).message}`); }
  }
  return added;
}
