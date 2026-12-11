import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectKey, projectsDir } from "./sessions";
import { enter, rsh } from "./ssh";

/*
 * In shared mode (see ssh.ts) the host holds one transcript per session, whichever machine wrote
 * the last turn. The host's copy is then the source of truth, and the local mirror is refreshed
 * from it before the ACP client lists, loads or resumes sessions.
 */

/**
 * The host command: reads `<file> <size> <mtime>` lines on stdin, the state of each host
 * transcript when this machine last pulled it. Prints every host transcript whose size or mtime
 * differs, each as a `<file> <bytes> <mtime>` header and those bytes.
 *
 * The comparison is against the host's own earlier state, never against the local mirror: the
 * mirror's mtime moves whenever this machine adds a turn, and its content is a subset of the
 * host's, so neither says whether another machine has added turns since.
 */
function pullCommand(cwd: string): string {
  const projects = `"\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')"`;
  return [
    `${enter(cwd)} && P=${projects} && L=$(cat)`,
    `[ -d "$P" ] || exit 0`,
    `cd "$P" && for f in *.jsonl; do`,
    `  [ -f "$f" ] || continue`,
    `  set -- $(stat -c '%s %Y' "$f"); n=$1; m=$2`,
    `  if ! printf '%s\\n' "$L" | grep -qxF "$f $n $m"; then printf '%s %s %s\\n' "$f" "$n" "$m"; head -c "$n" "$f"; fi`,
    `done`,
  ].join("\n");
}

/** Splits the pull output into files: a header line, then exactly that many bytes. */
function parse(bytes: Uint8Array): { name: string; state: string; data: Uint8Array }[] {
  const out: { name: string; state: string; data: Uint8Array }[] = [];
  let i = 0;
  while (i < bytes.length) {
    const nl = bytes.indexOf(10, i);
    if (nl < 0) break;
    const [name, size, mtime] = new TextDecoder().decode(bytes.subarray(i, nl)).split(" ");
    const n = Number(size);
    if (!name || !/^[\w-]+\.jsonl$/.test(name) || !Number.isFinite(n) || !mtime || nl + 1 + n > bytes.length) break;
    out.push({ name, state: `${n} ${mtime}`, data: bytes.subarray(nl + 1, nl + 1 + n) });
    i = nl + 1 + n;
  }
  return out;
}

const recent = new Map<string, number>();

/** Where this machine records the host state of each transcript it pulled, beside the mirror. */
const STATE = ".cc-remote-pulled.json";

function readState(dir: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(join(dir, STATE), "utf8"));
  } catch {
    return {}; // Never pulled into this folder.
  }
}

/**
 * Refreshes the local mirror of this directory's sessions from the host. Sessions live in this
 * process are skipped, and stay unrecorded so the next pull takes them: their mirror is being
 * appended to as we speak. Never throws; a failed pull leaves the mirror as it was.
 */
export async function pull(host: string, cwd: string, live: (id: string) => boolean): Promise<void> {
  const last = recent.get(cwd);
  if (last && Date.now() - last < 5000) return;
  recent.set(cwd, Date.now());
  try {
    const dir = join(projectsDir(), projectKey(cwd));
    const state = readState(dir);
    // A recorded state whose mirror is gone must not hold the file back.
    for (const name of Object.keys(state)) if (!existsSync(join(dir, name))) delete state[name];
    const listing = Object.entries(state).map(([name, s]) => `${name} ${s}\n`).join("");

    const proc = Bun.spawn([...rsh(), "-T", host, pullCommand(cwd)], { stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
    proc.stdin.write(listing);
    proc.stdin.end();
    const [out, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
    if (code !== 0) return console.error(`cc-remote: session pull from ${host} exited with ${code}`);

    const changed = parse(new Uint8Array(out));
    const files = changed.filter((f) => !live(f.name.slice(0, -".jsonl".length)));
    const skipped = changed.length - files.length;
    if (!files.length) {
      console.error(`cc-remote: sessions for ${cwd} up to date with ${host}${skipped ? ` (${skipped} in use, not pulled)` : ""}`);
      return;
    }
    mkdirSync(dir, { recursive: true });
    for (const f of files) {
      const tmp = join(dir, `.${f.name}.cc-remote-pull`);
      writeFileSync(tmp, f.data);
      renameSync(tmp, join(dir, f.name));
      state[f.name] = f.state;
    }
    writeFileSync(join(dir, STATE), JSON.stringify(state));
    console.error(`cc-remote: pulled ${files.length} session(s) for ${cwd} from ${host}${skipped ? ` (${skipped} in use, not pulled)` : ""}`);
  } catch (e) {
    console.error("cc-remote: session pull failed:", e);
  }
}
