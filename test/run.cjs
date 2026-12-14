// Tests the extension below its UI (server.ts, proxy.ts, bridge.ts, setup.ts, recent.ts) without VS Code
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
const vscodeStub = path.join(tmp, "node_modules", "vscode.js");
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
/** Sets a file's modification time, in seconds from now. */
const setModified = (file, seconds) => fs.utimesSync(file, Date.now() / 1000 + seconds, Date.now() / 1000 + seconds);
const serverPid = () => Number(fs.readFileSync(pidFile, "utf8"));

function setUp() {
  fs.mkdirSync(path.join(checkout, "dist", "collab"), { recursive: true });
  fs.writeFileSync(path.join(checkout, "dist", "collab", "index.html"), "");
  fs.mkdirSync(path.join(checkout, "node_modules", ".bin"), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "fake-vite-node.cjs"), path.join(checkout, "node_modules", ".bin", "vite-node"));
  fs.mkdirSync(path.join(checkout, "scripts"));
  fs.writeFileSync(path.join(checkout, "scripts", "collab-server.mts"), "");
  fs.mkdirSync(path.join(checkout, "src", "shared"), { recursive: true });
  fs.writeFileSync(path.join(checkout, "src", "shared", "deck.ts"), "");
  setModified(path.join(checkout, "src", "shared", "deck.ts"), -60);
  fs.mkdirSync(library);
  fs.mkdirSync(path.join(tmp, "node_modules"));
  fs.writeFileSync(
    vscodeStub,
    `class EventEmitter {
       listeners = new Set();
       event = (listener) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
       fire(value) { for (const listener of this.listeners) listener(value); }
       dispose() { this.listeners.clear(); }
     }
     const window = { warnings: [], showWarningMessage: (text) => window.warnings.push(text) };
     module.exports = { EventEmitter, window, workspace: { getConfiguration: () => ({ get: (key) => globalThis.deckwerkConfig[key] }) } };`,
  );
  esbuild.buildSync({
    entryPoints: ["server", "setup", "recent"].map((name) => path.join(repo, "src", `${name}.ts`)),
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["vscode"],
    outdir: tmp,
    outExtension: { ".js": ".cjs" },
  });
  process.env.FAKE_DIR = tmp;
}

/** The extension's settings, as the `vscode` stub reports them. */
globalThis.deckwerkConfig = { path: checkout, nodePath: path.dirname(process.execPath) };

const pools = [];
function newPool(extensionDir = repo) {
  const { ServerPool } = require(path.join(tmp, "server.cjs"));
  const lines = [];
  const pool = new ServerPool(extensionDir, { appendLine: (line) => lines.push(line), show: () => undefined });
  pools.push(pool);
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
    assert.ok(fs.existsSync(savedFile), "the server was asked to save (SIGINT)");
    assert.ok(!alive(pid));
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`), "the proxy is closed");
  },

  async "agents are given an address that reaches the server"() {
    const { pool } = newPool();
    await pool.acquire(library);
    const marker = JSON.parse(fs.readFileSync(path.join(library, ".deckwerk-server.json"), "utf8"));
    assert.match(await (await fetch(marker.url)).text(), /^fake deck server /);
    assert.equal(marker.token, "secret");
    assert.equal(marker.pid, serverPid());
  },

  async "a deck is not shown before the bridge is up"() {
    const slow = path.join(tmp, "slow-extension", "out");
    fs.mkdirSync(slow, { recursive: true });
    const bridge = JSON.stringify(path.join(repo, "out", "bridge.mjs"));
    fs.writeFileSync(path.join(slow, "bridge.mjs"), `setTimeout(() => import(${bridge}), 1000);`);
    const { pool } = newPool(path.dirname(slow));
    const port = await pool.acquire(library);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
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
    assert.ok(fs.existsSync(savedFile), "it was asked to save (SIGINT), not killed");
  },
};

Object.assign(tests, {
  async "an outdated DeckWerk build is noticed, and a server start warns about it"() {
    const { staleness } = require(path.join(tmp, "setup.cjs"));
    const { window } = require(vscodeStub);
    const source = path.join(checkout, "src", "shared", "deck.ts");
    const lock = (file, packages) => fs.writeFileSync(path.join(checkout, file), JSON.stringify({ packages }));
    const wanted = {
      "": { version: "1.0.0" },
      "node_modules/a": { version: "1.0.0" },
      "node_modules/other-platform": { version: "1.0.0", optional: true },
    };
    lock("package-lock.json", wanted);
    lock("node_modules/.package-lock.json", { "node_modules/a": { version: "1.0.0" } });
    assert.deepEqual(await staleness(checkout), []);

    lock("package-lock.json", { ...wanted, "node_modules/a": { version: "2.0.0" } });
    assert.match((await staleness(checkout)).join(), /npm ci/, "another version");
    lock("package-lock.json", { ...wanted, "node_modules/b": { version: "1.0.0" } });
    assert.match((await staleness(checkout)).join(), /npm ci/, "a new package");
    lock("package-lock.json", wanted);

    setModified(source, 60);
    const { pool } = newPool();
    await pool.acquire(library); // starts anyway
    await until("the warning", () => window.warnings.length === 1);
    assert.match(window.warnings[0], /npm run build:collab/);
    await pool.dispose();
    setModified(source, -60);
  },

  async "Check Setup reports each problem on its own"() {
    const { checkSetup } = require(path.join(tmp, "setup.cjs"));
    const { path: configured } = globalThis.deckwerkConfig;
    const problems = async () => Object.fromEntries((await checkSetup()).map((c) => [c.name, c.problem]));
    const found = await problems();
    assert.equal(found["Settings: DeckWerk checkout and Node >= 22"], undefined);
    assert.equal(found["Private network namespace"], undefined);
    assert.equal(found["Packages and browser client up to date"], undefined);
    assert.match(found["Keynote importer"], /setup:importers/); // the stand-in checkout has none
    globalThis.deckwerkConfig.path = tmp;
    assert.match((await problems())["Settings: DeckWerk checkout and Node >= 22"], /not a DeckWerk checkout/);
    globalThis.deckwerkConfig.path = configured;
  },

  async "recent decks: newest first, one per deck, existing only"() {
    const { RecentDecks } = require(path.join(tmp, "recent.cjs"));
    const stored = {};
    const recent = new RecentDecks({
      get: (key, fallback) => stored[key] ?? fallback,
      update: async (key, value) => void (stored[key] = value),
    });
    const [a, b] = ["a", "b"].map((name) => path.join(tmp, "decks", name));
    for (const dir of [a, b]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "deck.json"), "{}");
    }
    let changes = 0;
    recent.onDidChange(() => changes++);
    await recent.add(a);
    await recent.add(b);
    assert.equal(changes, 2, "the sidebar is told");
    assert.deepEqual(recent.list(), [b, a]);
    const link = path.join(tmp, "decks-link");
    fs.symlinkSync(path.join(tmp, "decks"), link);
    await recent.add(path.join(link, "a"));
    assert.deepEqual(recent.list(), [path.join(link, "a"), b], "the same deck by another path");
    fs.rmSync(path.join(b, "deck.json"));
    assert.deepEqual(recent.list(), [path.join(link, "a")]);
    await recent.remove(path.join(link, "a"));
    assert.deepEqual(recent.list(), []);
    for (let i = 0; i < 20; i++) await recent.add(path.join(tmp, `gone-${i}`));
    assert.equal(stored.recentDecks.length, 15);
  },
});

async function main() {
  if (process.argv[2] === "host") {
    // The "extension host" of the test that kills it: serves the library until it is killed.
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
    // A failed test must not leave its server to the next one.
    await Promise.all(pools.splice(0).map((pool) => pool.dispose()));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

main();
