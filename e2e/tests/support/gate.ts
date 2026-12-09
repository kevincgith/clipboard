// The room server limits each network address: 10 rooms made a minute, and
// 30 room lookups or connections opened a minute (worker/wrangler.jsonc).
// Every browser in these tests is the same address, so the tests keep under
// those limits themselves rather than weaken the server: each room made and
// each lookup or connection passes this gate first, which waits (only as long
// as it must) while the last minute already holds a few less than the limit.
// The count is kept in a file for the run, so it survives Playwright starting
// a new worker process after a failure.
import fs from "node:fs";
import path from "node:path";

const LIMITS = {
  create: { max: 8, ms: 60_000 }, // the server allows 10
  open: { max: 25, ms: 60_000 }, // the server allows 30
} as const;
type Kind = keyof typeof LIMITS;

const file = () => path.join(process.env.CLIPBOARD_E2E_DIR ?? "/tmp", "gate.json");
const read = (): Record<string, number[]> => {
  try {
    return JSON.parse(fs.readFileSync(file(), "utf8"));
  } catch {
    return {};
  }
};

// The gate is passed one at a time, in order.
let line: Promise<void> = Promise.resolve();

export function pass(kind: Kind): Promise<void> {
  const turn = line.then(async () => {
    const { max, ms } = LIMITS[kind];
    for (;;) {
      const now = Date.now(), all = read();
      // (A second's slack each side: the server's window isn't ours.)
      const recent = (all[kind] ?? []).filter((t) => now - t < ms + 1000);
      if (recent.length < max) {
        all[kind] = [...recent, now];
        fs.writeFileSync(file(), JSON.stringify(all));
        return;
      }
      await new Promise((go) => setTimeout(go, recent[0] + ms + 1000 - now + 50));
    }
  });
  line = turn.catch(() => {});
  return turn;
}
