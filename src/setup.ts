import * as vscode from "vscode";
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

// What DeckWerk's server needs from this machine and from the DeckWerk checkout:
// `readSetup` and `staleness` guard every server start, `checkSetup` is the full report.

const run = promisify(execFile);

// The namespace (and /proc, which the proxy reads) exist only on Linux. Elsewhere, e.g. a
// local macOS VS Code, the server runs on loopback on a free port: single-user, so the
// namespace and the uid check are not needed.
export const LINUX = process.platform === "linux";

const IP = ["/usr/sbin/ip", "/sbin/ip", "/usr/bin/ip"].find((p) => fs.existsSync(p)) ?? "ip";
/** Shell command that brings up loopback, which starts down in a new namespace. */
export const LOOPBACK_UP = `${IP} link set lo up`;

/** The command line that runs `script` with `sh`, in a private user + network namespace on Linux. */
export function isolated(script: string): [command: string, args: string[]] {
  return LINUX
    ? ["unshare", ["--user", "--map-root-user", "--net", "sh", "-c", script]]
    : ["sh", ["-c", script]];
}

export interface Setup {
  /** The DeckWerk checkout. */
  checkout: string;
  /** Folder of `node`, "" when it is the one on PATH. */
  nodeDir: string;
  node: string;
}

/** The settings, checked; throws with what to change. */
export function readSetup(): Setup {
  const cfg = vscode.workspace.getConfiguration("deckwerk");
  const checkout = cfg.get<string>("path")?.trim();
  if (!checkout) throw new Error("Set `deckwerk.path` to your DeckWerk checkout.");
  if (!fs.existsSync(path.join(checkout, "scripts", "collab-server.mts"))) {
    throw new Error(`${checkout} is not a DeckWerk checkout: set \`deckwerk.path\`.`);
  }
  const nodeDir = cfg.get<string>("nodePath")?.trim() ?? "";
  const node = nodeDir ? path.join(nodeDir, "node") : "node";
  let version: string;
  try {
    version = execFileSync(node, ["--version"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error(`Cannot run \`${node}\`: set \`deckwerk.nodePath\` to a folder with Node >= 22.`);
  }
  if (Number(version.slice(1).split(".")[0]) < 22) {
    throw new Error(`DeckWerk needs Node >= 22, \`${node}\` is ${version}: set \`deckwerk.nodePath\`.`);
  }
  return { checkout, nodeDir, node };
}

export const clientPage = (checkout: string) => path.join(checkout, "dist", "collab", "index.html");

/** DeckWerk's bundled media tools, by name. */
export function bundledTools(checkout: string): Record<string, string> {
  const modules = path.join(checkout, "node_modules");
  return {
    ffmpeg: path.join(modules, "ffmpeg-static", "ffmpeg"),
    ffprobe: path.join(modules, "ffprobe-static", "bin", process.platform, process.arch, "ffprobe"),
  };
}

/**
 * Whether the checkout was updated (e.g. by `git pull`) without the steps that follow:
 * the server runs from source, but its packages and the browser client are built, and
 * would silently be those of the older version. One line per problem.
 */
export async function staleness(checkout: string): Promise<string[]> {
  const problems: string[] = [];
  if (await packagesStale(checkout)) {
    problems.push(`DeckWerk's packages do not match its package-lock.json: run \`npm ci\` in ${checkout}.`);
  }
  if (await clientStale(checkout)) {
    problems.push(`DeckWerk's browser client is older than its source: run \`npm run build:collab\` in ${checkout}.`);
  }
  return problems;
}

interface Lock {
  packages?: Record<string, { version?: string; optional?: boolean; devOptional?: boolean }>;
}

/** Compares the lockfile with npm's record of what it installed. */
async function packagesStale(checkout: string): Promise<boolean> {
  const read = async (...file: string[]) =>
    (JSON.parse(await fs.promises.readFile(path.join(checkout, ...file), "utf8")) as Lock).packages ?? {};
  let wanted, installed;
  try {
    wanted = await read("package-lock.json");
    installed = await read("node_modules", ".package-lock.json");
  } catch {
    return false; // not installed by npm: nothing to compare
  }
  return Object.entries(wanted).some(([name, pkg]) => {
    if (!name) return false; // DeckWerk itself
    const have = installed[name];
    // Packages for other platforms are in the lockfile but not installed.
    return have ? have.version !== pkg.version : !pkg.optional && !pkg.devOptional;
  });
}

async function clientStale(checkout: string): Promise<boolean> {
  const { mtimeMs: built } = await fs.promises.stat(clientPage(checkout));
  const newer = async (file: string) => (await fs.promises.stat(file)).mtimeMs > built;
  const entries = await fs.promises.readdir(path.join(checkout, "src"), { recursive: true, withFileTypes: true });
  const sources = entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath ?? e.path, e.name));
  return (await Promise.all(sources.map(newer))).includes(true);
}

export interface Check {
  name: string;
  /** What is wrong and what to do about it; undefined when the check passed. */
  problem?: string;
}

/** Everything a server start depends on, each checked on its own. */
export async function checkSetup(): Promise<Check[]> {
  const checks: Check[] = [];
  const check = async (name: string, test: () => unknown, fix = "") => {
    try {
      await test();
      checks.push({ name });
    } catch (err) {
      const { stderr, message } = err as Error & { stderr?: string };
      checks.push({ name, problem: [stderr?.trim() || message, fix].filter(Boolean).join("\n") });
    }
  };

  let setup: Setup | undefined;
  await check("Settings: DeckWerk checkout and Node >= 22", () => (setup = readSetup()));
  await check(
    "Private network namespace",
    () => run(...isolated(LINUX ? LOOPBACK_UP : "true")),
    "The server needs `unshare`, `ip` and unprivileged user namespaces on this machine.",
  );
  if (!setup) return checks;

  const { checkout, node } = setup;
  const inCheckout = { cwd: checkout };
  await check("Packages and browser client up to date", async () => {
    if (!fs.existsSync(clientPage(checkout))) {
      throw new Error(`No browser client: run \`npm run build:collab\` in ${checkout}.`);
    }
    const stale = await staleness(checkout);
    if (stale.length) throw new Error(stale.join("\n"));
  });
  await check("Electron", () => run(node, ["scripts/check-collab-environment.cjs"], inCheckout));
  for (const [name, bundled] of Object.entries(bundledTools(checkout))) {
    await check(name, () => run(fs.existsSync(bundled) ? bundled : name, ["-version"]), `Run \`npm ci\` in ${checkout}.`);
  }
  const venv = path.join(checkout, ".venv-import", "bin", "python");
  const python = fs.existsSync(venv) ? venv : "python3";
  for (const [name, script] of [
    ["Keynote importer", "importers/keynote/import_keynote.py"],
    ["PowerPoint importer", "importers/pptx/import_pptx.py"],
  ]) {
    await check(
      name,
      () => run(python, [script, "--self-check"], inCheckout),
      `If its Python changed, rebuild it in ${checkout}: \`rm -rf .venv-import && npm run setup:importers\`.`,
    );
  }
  return checks;
}
