import * as vscode from "vscode";
import { ChildProcess, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { Proxy, startProxy } from "./proxy";
import { LINUX, LOOPBACK_UP, bundledTools, clientPage, isolated, readSetup, staleness } from "./setup";

// One DeckWerk collab server per library (the folder holding the deck folders).
//
// The server has no authentication, and this node is shared, so it never
// listens where others can reach it: it runs in a private user + network
// namespace (`unshare -rn`), whose 127.0.0.1:5800 exists only in there. A
// bridge inside (bridge.ts) exposes it as a unix socket in a 0700 dir, and
// proxy.ts re-exposes that on loopback to our own uid; VS Code forwards the
// proxy's port to the UI.

const INNER_PORT = 5800;
const READY_TIMEOUT_MS = 120_000;
const BRIDGE_TIMEOUT_MS = 10_000;
const IDLE_STOP_MS = 30_000;
/** How much of the server's stderr a start failure quotes. */
const ERROR_TAIL_LINES = 15;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** The bridge starts alongside the server, and may be the later of the two. */
async function socketReady(socketPath: string): Promise<void> {
  for (const end = Date.now() + BRIDGE_TIMEOUT_MS; !fs.existsSync(socketPath); ) {
    if (Date.now() > end) throw new Error("The bridge to the DeckWerk server did not start");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Per-user state: unix sockets, and which window serves which library. */
const STATE_DIR = path.join(os.tmpdir(), `deckwerk-vscode-${process.getuid!()}`);

interface Owner {
  pid: number;
  port: number;
}

class DeckServer {
  private stopping = false;

  private constructor(
    readonly port: number,
    private readonly child: ChildProcess,
    private readonly proxy: Proxy,
    private readonly runDir: string,
    private readonly ownerFile: string,
  ) {}

  /** `onExit` is called if the server later exits without `stop()`. */
  static async start(
    root: string,
    extensionDir: string,
    log: vscode.OutputChannel,
    onExit: () => void,
  ): Promise<DeckServer> {
    const { checkout, nodeDir, node } = readSetup();
    if (!fs.existsSync(clientPage(checkout))) {
      throw new Error(`No browser client in ${checkout}: run \`npm run build:collab\` there once.`);
    }
    // Only a warning: an outdated build usually still works.
    void staleness(checkout).then(
      (problems) => {
        for (const problem of problems) {
          log.appendLine(`[deckwerk] ${problem}`);
          void vscode.window.showWarningMessage(problem);
        }
      },
      (err) => log.appendLine(`[deckwerk] could not check the DeckWerk build: ${err}`),
    );

    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(STATE_DIR, 0o700);
    const runDir = fs.mkdtempSync(path.join(STATE_DIR, "run-"));
    const socketPath = path.join(runDir, "server.sock");

    // Run as uid 0 inside the namespace, where Electron refuses to start sandboxed.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: [ffmpegShim(checkout, runDir), nodeDir, process.env.PATH].filter(Boolean).join(path.delimiter),
      ELECTRON_DISABLE_SANDBOX: "1",
    };
    // The extension host is itself Electron-as-Node; DeckWerk's Electron helpers must not be.
    for (const key of ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "DISPLAY", "WAYLAND_DISPLAY"]) delete env[key];

    const innerPort = LINUX ? INNER_PORT : await freePort();
    // --no-tutorial: DeckWerk would otherwise write a `~tutorial` deck into the library.
    const script =
      (LINUX ? `${LOOPBACK_UP} && ` : "") +
      `{ "$1" "$2" "$3" ${innerPort} & exec "$1" "$4" ` +
      `--config vitest.config.ts scripts/collab-server.mts "$5" ` +
      `--host 127.0.0.1 --port ${innerPort} --no-local-agents --no-tutorial; }`;
    const args = [
      node,
      path.join(extensionDir, "out", "bridge.mjs"),
      socketPath,
      path.join(checkout, "node_modules", ".bin", "vite-node"),
      root,
    ];
    log.appendLine(`[deckwerk] starting the server for ${root}`);
    // Its own process group, so stopping it also stops the bridge and Electron helpers.
    // fd 3 is a pipe nobody writes to: it ends when this extension host dies, which is
    // how the bridge learns to stop a server we can no longer stop ourselves.
    const [command, commandArgs] = isolated(script);
    const child = spawn(command, [...commandArgs, "sh", ...args], {
      cwd: checkout,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    child.stdio[3]!.on("error", () => undefined);
    const tail: string[] = [];
    readline.createInterface({ input: child.stderr! }).on("line", (line) => {
      log.appendLine(line);
      tail.push(line);
      if (tail.length > ERROR_TAIL_LINES) tail.shift();
    });

    try {
      await new Promise<void>((resolve, reject) => {
        // The reason is whatever the server last wrote to stderr.
        const fail = (what: string) => reject(new Error([what, ...tail].join("\n")));
        const timer = setTimeout(() => fail("DeckWerk server did not start in time"), READY_TIMEOUT_MS);
        readline.createInterface({ input: child.stdout! }).on("line", (line) => {
          log.appendLine(line);
          if (line.startsWith("{") && line.includes('"status":"serving"')) {
            clearTimeout(timer);
            resolve();
          }
        });
        // e.g. no `unshare`: without this listener the error would be thrown in the extension host.
        child.once("error", (err) => {
          clearTimeout(timer);
          fail(`Cannot start the DeckWerk server: ${err.message}`);
        });
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          // A moment for the last of stderr, which can arrive after the exit.
          setTimeout(() => fail(`DeckWerk server exited (${signal ?? `code ${code}`})`), 200);
        });
      });
      await socketReady(socketPath);
    } catch (err) {
      killGroup(child, "SIGKILL");
      fs.rmSync(runDir, { recursive: true, force: true });
      throw err;
    }

    const proxy = await startProxy(socketPath, (line) => log.appendLine(line));
    const ownerFile = ownerFileOf(root);
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, port: proxy.port } satisfies Owner));
    try {
      announceToAgents(root, proxy.port);
    } catch (err) {
      log.appendLine(`[deckwerk] agents cannot edit the open decks: ${err}`);
    }
    log.appendLine(`[deckwerk] serving ${root} on 127.0.0.1:${proxy.port} (own uid only)`);
    const server = new DeckServer(proxy.port, child, proxy, runDir, ownerFile);
    child.once("exit", (code, signal) => {
      if (server.stopping) return;
      log.appendLine(`[deckwerk] the server for ${root} exited on its own (${signal ?? `code ${code}`})`);
      // Other windows must not be sent to a dead server.
      proxy.close();
      fs.rmSync(ownerFile, { force: true });
      onExit();
    });
    return server;
  }

  get alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  /**
   * SIGINT first: the server saves open decks before it exits. Not SIGTERM, which vite
   * (under vite-node) answers by exiting at once, losing edits of the last second.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.proxy.close();
    fs.rmSync(this.ownerFile, { force: true });
    if (this.alive) {
      const exited = new Promise((resolve) => this.child.once("exit", resolve));
      killGroup(this.child, "SIGINT");
      const timer = setTimeout(() => killGroup(this.child, "SIGKILL"), 10_000);
      await exited;
      clearTimeout(timer);
    }
    killGroup(this.child, "SIGKILL"); // whatever of the group outlived the server
    fs.rmSync(this.runDir, { recursive: true, force: true });
  }
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid!, signal);
  } catch {
    // group already gone
  }
}

/**
 * DeckWerk's server leaves its address in the library, where `slide-agent` finds it and
 * sends its edits to the live deck; it refuses to edit if the server does not answer.
 * That address exists only in the namespace, so put the proxy's in its place. The server
 * removes the file when it stops.
 */
function announceToAgents(root: string, port: number): void {
  const file = path.join(root, ".deckwerk-server.json");
  if (!fs.existsSync(file)) return; // DeckWerk before 0.3.3: agents write the deck's files
  const marker = JSON.parse(fs.readFileSync(file, "utf8")) as { url: string };
  const draft = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(draft, JSON.stringify({ ...marker, url: `http://127.0.0.1:${port}` }, null, 2));
  fs.renameSync(draft, file); // at once: an agent may be reading it
}

function ownerFileOf(root: string): string {
  const key = crypto.createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  return path.join(STATE_DIR, `${key}.json`);
}

/**
 * Started under vite-node, DeckWerk does not find its bundled ffmpeg/ffprobe
 * and falls back to PATH; put them there.
 */
function ffmpegShim(checkout: string, runDir: string): string {
  const bin = path.join(runDir, "bin");
  fs.mkdirSync(bin);
  for (const [name, target] of Object.entries(bundledTools(checkout))) {
    if (fs.existsSync(target)) fs.symlinkSync(target, path.join(bin, name));
  }
  return bin;
}

/** The port of a server another VS Code window already runs for this library. */
function runningElsewhere(root: string): number | null {
  try {
    const owner = JSON.parse(fs.readFileSync(ownerFileOf(root), "utf8")) as Owner;
    if (owner.pid === process.pid) return null;
    process.kill(owner.pid, 0);
    return owner.port;
  } catch {
    return null;
  }
}

/**
 * The servers this window runs, counted by open tabs. A library is served by
 * one server only — DeckWerk's server must be the single writer of its decks —
 * so a library another window already serves is reused, not started again.
 */
export class ServerPool {
  private servers = new Map<string, Promise<DeckServer>>();
  private users = new Map<string, number>();
  private idle = new Map<string, NodeJS.Timeout>();
  /** Servers on their way down: a library is not served again until its last server is gone. */
  private stopping = new Map<string, Promise<void>>();
  private readonly exited = new vscode.EventEmitter<string>();
  /** Fires with the library of a server of this window that exited on its own. */
  readonly onDidExit = this.exited.event;

  constructor(
    private readonly extensionDir: string,
    private readonly log: vscode.OutputChannel,
  ) {}

  showLog(): void {
    this.log.show(true);
  }

  /** The proxy port serving `root`; pair every call with `release(root)`. */
  async acquire(root: string): Promise<number> {
    clearTimeout(this.idle.get(root));
    this.idle.delete(root);
    this.users.set(root, (this.users.get(root) ?? 0) + 1);
    await this.stopping.get(root);
    let server = this.servers.get(root);
    // A server that died on its own (see Output › DeckWerk) is started again.
    if (server && !(await server.then((s) => s.alive, () => false))) {
      await this.stop(root);
      server = undefined;
    }
    if (!server) {
      const elsewhere = runningElsewhere(root);
      if (elsewhere !== null) return elsewhere;
      server = DeckServer.start(root, this.extensionDir, this.log, () => this.exited.fire(root));
      this.servers.set(root, server);
      server.catch(() => this.servers.delete(root));
    }
    try {
      return (await server).port;
    } catch (err) {
      this.users.set(root, (this.users.get(root) ?? 1) - 1);
      throw err;
    }
  }

  release(root: string): void {
    const left = (this.users.get(root) ?? 1) - 1;
    this.users.set(root, left);
    if (left > 0 || !this.servers.has(root)) return;
    this.idle.set(root, setTimeout(() => void this.stop(root), IDLE_STOP_MS));
  }

  private stop(root: string): Promise<void> {
    const server = this.servers.get(root);
    this.servers.delete(root);
    this.idle.delete(root);
    if (!server) return this.stopping.get(root) ?? Promise.resolve();
    this.log.appendLine(`[deckwerk] stopping the server for ${root}`);
    const done = server
      .then((s) => s.stop(), () => undefined)
      .finally(() => {
        if (this.stopping.get(root) === done) this.stopping.delete(root);
      });
    this.stopping.set(root, done);
    return done;
  }

  async dispose(): Promise<void> {
    for (const timer of this.idle.values()) clearTimeout(timer);
    await Promise.all([...this.servers.keys()].map((root) => this.stop(root)));
    await Promise.all(this.stopping.values());
    this.exited.dispose();
  }
}
