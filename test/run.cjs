// Tests the server side of the extension (server.ts, proxy.ts, bridge.ts) without VS Code
// or a DeckWerk checkout: `vscode` is a stub and the collab server is fake-vite-node.cjs,
// but the namespace, the bridge, the proxy and the process handling are the real ones.
//   npm test
const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deckwerk-vscode-test-"));
const checkout = path.join(tmp, "checkout");
const library = path.join(tmp, "library");
const pidFile = path.join(tmp, "pid");
const savedFile = path.join(tmp, "saved");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(what, condition) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await sleep(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}
const serverPid = () => Number(fs.readFileSync(pidFile, "utf8"));

function setUp() {
  fs.mkdirSync(path.join(checkout, "dist", "collab"), { recursive: true });
  fs.writeFileSync(path.join(checkout, "dist", "collab", "index.html"), "");
  fs.mkdirSync(path.join(checkout, "node_modules", ".bin"), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "fake-vite-node.cjs"), path.join(checkout, "node_modules", ".bin", "vite-node"));
  fs.mkdirSync(library);
  fs.writeFileSync(
    path.join(tmp, "vscode.cjs"),
    `class EventEmitter {
       listeners = new Set();
       event = (listener) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
       fire(value) { for (const listener of this.listeners) listener(value); }
       dispose() { this.listeners.clear(); }
     }
     module.exports = { EventEmitter, workspace: { getConfiguration: () => ({ get: (key) => globalThis.deckwerkConfig[key] }) } };`,
  );
  esbuild.buildSync({
    entryPoints: [path.join(repo, "src", "server.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    alias: { vscode: path.join(tmp, "vscode.cjs") },
    outfile: path.join(tmp, "server.cjs"),
  });
  process.env.FAKE_DIR = tmp;
}

/** The extension's settings, as the `vscode` stub reports them. */
globalThis.deckwerkConfig = { path: checkout, nodePath: path.dirname(process.execPath) };

function newPool() {
  const { ServerPool } = require(path.join(tmp, "server.cjs"));
  const lines = [];
  const pool = new ServerPool(repo, { appendLine: (line) => lines.push(line), show: () => undefined });
  return { pool, lines };
}

const tests = {
  async "serves the library through the proxy, and stops the server when disposed"() {
    const { pool } = newPool();
    const port = await pool.acquire(library);
    assert.equal(await pool.acquire(library), port, "a second tab shares the server");
    const body = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(body, /^fake deck server /);
    assert.ok(body.includes(` ${library} `), "the server is given the library");
    assert.ok(body.includes("--no-tutorial"));
    const pid = serverPid();
    await pool.dispose();
    assert.ok(fs.existsSync(savedFile), "the server was asked to save (SIGTERM)");
    assert.ok(!alive(pid));
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`), "the proxy is closed");
  },

  async "a server that fails to start says why"() {
    const { pool } = newPool();
    process.env.FAKE_MODE = "fail";
    await assert.rejects(pool.acquire(library), /exited \(code 1\)\nfake server: refusing to start, no importers/);
    delete process.env.FAKE_MODE;
    const port = await pool.acquire(library);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200, "the next try starts it");
    await pool.dispose();
  },

  async "a missing node is reported, not thrown raw"() {
    const { pool } = newPool();
    const { nodePath } = globalThis.deckwerkConfig;
    globalThis.deckwerkConfig.nodePath = path.join(tmp, "nowhere");
    await assert.rejects(pool.acquire(library), /set `deckwerk.nodePath`/);
    globalThis.deckwerkConfig.nodePath = nodePath;
    await pool.dispose();
  },

  async "a server that dies is announced, and started again on demand"() {
    const { pool } = newPool();
    const exited = [];
    pool.onDidExit((root) => exited.push(root));
    const port = await pool.acquire(library);
    const pid = serverPid();
    process.kill(pid, "SIGKILL");
    await until("the exit event", () => exited.length === 1);
    assert.deepEqual(exited, [library]);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`), "the dead server's proxy is closed");
    pool.release(library);
    const again = await pool.acquire(library);
    assert.equal((await fetch(`http://127.0.0.1:${again}/`)).status, 200);
    assert.notEqual(serverPid(), pid);
    await pool.dispose(); // must not hang on the server that was killed by a signal
  },

  async "a library is not served again while its last server is still stopping"() {
    const { pool } = newPool();
    await pool.acquire(library);
    const first = serverPid();
    const stopped = pool.stop(library); // what the idle timer does
    const port = await pool.acquire(library);
    assert.ok(!alive(first), "the first server was gone before the second started");
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
    await stopped;
    await pool.dispose();
  },

  async "the server stops when the extension host is killed"() {
    const host = fork(__filename, ["host"], { env: { ...process.env, TEST_TMP: tmp }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    await new Promise((resolve) => host.once("message", resolve));
    const pid = serverPid();
    assert.ok(alive(pid));
    host.kill("SIGKILL");
    await until("the orphaned server to stop", () => !alive(pid));
    assert.ok(fs.existsSync(savedFile), "it was asked to save (SIGTERM), not killed");
  },
};

async function main() {
  if (process.argv[2] === "host") {
    // The "extension host" of the last test: serves the library until it is killed.
    globalThis.deckwerkConfig.path = path.join(process.env.TEST_TMP, "checkout");
    const { ServerPool } = require(path.join(process.env.TEST_TMP, "server.cjs"));
    const pool = new ServerPool(repo, { appendLine: () => undefined });
    await pool.acquire(path.join(process.env.TEST_TMP, "library"));
    process.send("serving");
    return;
  }
  setUp();
  let failed = 0;
  for (const [name, test] of Object.entries(tests)) {
    fs.rmSync(savedFile, { force: true });
    try {
      await test();
      console.log(`ok   ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAIL ${name}\n${error.stack}`);
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

main();
