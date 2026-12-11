import { mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectKey, projectsDir } from "./sessions";
import { enter, rsh } from "./ssh";

/*
 * In shared mode (see ssh.ts) the host holds one transcript per session, whichever machine wrote
 * the last turn. The host's copy is then the source of truth, and the local mirror is refreshed
 * from it before the ACP client lists, loads or resumes sessions.
 */

/** Seconds a host file must be newer than the local one before it replaces it (clock skew). */
const SKEW = 2;

/**
 * The host command: reads `<file> <local mtime>` lines on stdin, then prints every host transcript
 * of the folder that is missing locally or newer, each as a `<file> <bytes>` header and the bytes.
 */
function pullCommand(cwd: string): string {
  const projects = `"\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')"`;
  return [
    `${enter(cwd)} && P=${projects} && L=$(cat)`,
    `[ -d "$P" ] || exit 0`,
    `cd "$P" && for f in *.jsonl; do`,
    `  [ -f "$f" ] || continue`,
    `  h=$(stat -c %Y "$f"); l=$(printf '%s\\n' "$L" | awk -v f="$f" '$1==f {print $2}')`,
    `  if [ -z "$l" ] || [ "$h" -gt $((l + ${SKEW})) ]; then n=$(wc -c <"$f"); printf '%s %s\\n' "$f" "$n"; head -c "$n" "$f"; fi`,
    `done`,
  ].join("\n");
}

/** Splits the pull output into files: a header line, then exactly that many bytes. */
function parse(bytes: Uint8Array): { name: string; data: Uint8Array }[] {
  const out: { name: string; data: Uint8Array }[] = [];
  let i = 0;
  while (i < bytes.length) {
    const nl = bytes.indexOf(10, i);
    if (nl < 0) break;
    const [name, size] = new TextDecoder().decode(bytes.subarray(i, nl)).split(" ");
    const n = Number(size);
    if (!name || !/^[\w-]+\.jsonl$/.test(name) || !Number.isFinite(n) || nl + 1 + n > bytes.length) break;
    out.push({ name, data: bytes.subarray(nl + 1, nl + 1 + n) });
    i = nl + 1 + n;
  }
  return out;
}

const recent = new Map<string, number>();

/**
 * Refreshes the local mirror of this directory's sessions from the host. Sessions live in this
 * process are skipped: their mirror is being appended to as we speak. Never throws; a failed pull
 * leaves the mirror as it was.
 */
export async function pull(host: string, cwd: string, live: (id: string) => boolean): Promise<void> {
  const last = recent.get(cwd);
  if (last && Date.now() - last < 5000) return;
  recent.set(cwd, Date.now());
  try {
    const dir = join(projectsDir(), projectKey(cwd));
    let local: string[] = [];
    try {
      local = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {} // No mirror yet.
    const listing = local.map((f) => `${f} ${Math.floor(statSync(join(dir, f)).mtimeMs / 1000)}`).join("\n");

    const proc = Bun.spawn([...rsh(), "-T", host, pullCommand(cwd)], { stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
    proc.stdin.write(listing ? `${listing}\n` : "");
    proc.stdin.end();
    const [out, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
    if (code !== 0) return console.error(`cc-remote: session pull from ${host} exited with ${code}`);

    const files = parse(new Uint8Array(out)).filter((f) => !live(f.name.slice(0, -".jsonl".length)));
    if (!files.length) return;
    mkdirSync(dir, { recursive: true });
    for (const f of files) {
      const tmp = join(dir, `.${f.name}.cc-remote-pull`);
      writeFileSync(tmp, f.data);
      renameSync(tmp, join(dir, f.name));
    }
    console.error(`cc-remote: pulled ${files.length} session(s) for ${cwd} from ${host}`);
  } catch (e) {
    console.error("cc-remote: session pull failed:", e);
  }
}
