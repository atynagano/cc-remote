import { release, type } from "node:os";
import { dirname, join } from "node:path";
import { LOCAL } from "./names";
import { WINDOWS } from "./platform";
import { home } from "./tools/util";

/**
 * Runs git with no stdin, like the tools do. Bun Shell's `$` hands the child our stdin, and on
 * Windows the child never finishes while the ACP connection is reading that same pipe.
 */
async function run(args: string[], cwd: string): Promise<string> {
  try {
    const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 ? out.trim() : "";
  } catch {
    return ""; // No git on PATH.
  }
}

/** CLAUDE.md files claude would load for this directory: the user's, then every ancestor's, nearest last. */
async function memory(cwd: string): Promise<string> {
  const dirs: string[] = [];
  for (let d = cwd; ; d = dirname(d)) {
    dirs.unshift(d);
    if (d === dirname(d)) break;
  }
  const candidates = [
    join(home, ".claude", "CLAUDE.md"),
    ...dirs.flatMap((d) => [join(d, "CLAUDE.md"), join(d, ".claude", "CLAUDE.md"), join(d, "CLAUDE.local.md")]),
  ];
  const found: string[] = [];
  for (const path of new Set(candidates)) {
    const file = Bun.file(path);
    if (await file.exists()) found.push(`Contents of ${path}:\n\n${(await file.text()).trim()}`);
  }
  if (!found.length) return "";
  return `\n\n# claudeMd\nCodebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\n${found.join("\n\n")}`;
}

async function git(cwd: string): Promise<string> {
  const branch = await run(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  if (!branch) return "";
  const status = (await run(["status", "--short"], cwd)).split("\n").slice(0, 40).join("\n");
  const log = await run(["log", "--oneline", "-5"], cwd);
  return `\n\n# gitStatus\nThis is the git status of the working directory at the start of the conversation.\nCurrent branch: ${branch}\n\nStatus:\n${status || "(clean)"}\n\nRecent commits:\n${log}`;
}

/**
 * Appended to Claude Code's own system prompt. With excludeDynamicSections, claude moves its
 * machine-specific sections (its cwd, git status, memory paths) out of the system prompt; this
 * supplies the local ones in their place.
 */
export async function environment(cwd: string, addDirs: string[] = []): Promise<string> {
  const [gitStatus, claudeMd] = await Promise.all([git(cwd), memory(cwd)]);
  const extra = addDirs.length ? `\n - Additional working directories: ${addDirs.join(", ")}` : "";
  return `# Environment (cc-remote)
This session runs through cc-remote. Your ${LOCAL.slice(0, -1).join(", ")} and ${LOCAL.at(-1)} tools execute on the user's machine, not on the machine hosting this session. Any other working directory you are told about belongs to the host; ignore it and use this one.
 - Working directory: ${cwd}${extra}
 - Is a git repository: ${gitStatus ? "yes" : "no"}
 - Platform: ${process.platform}
 - OS version: ${type()} ${release()}
 - Shell: ${WINDOWS ? "PowerShell" : "bash"}${gitStatus}${claudeMd}`;
}
