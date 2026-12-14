// Stands in for DeckWerk's `node_modules/.bin/vite-node` in test/run.cjs: started with the
// collab server's arguments, it serves one page on --port and reports like the real server.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const dir = process.env.FAKE_DIR;

if (process.env.FAKE_MODE === "fail") {
  process.stderr.write("fake server: refusing to start, no importers\n");
  process.exit(1);
}
fs.writeFileSync(path.join(dir, "pid"), String(process.pid));
// Like DeckWerk under vite-node: SIGINT saves, SIGTERM exits without (vite handles it).
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => {
  fs.writeFileSync(path.join(dir, "saved"), "");
  process.exit(0);
});
// Like DeckWerk, announce the address to agents before reporting ready.
const library = args[args.indexOf("scripts/collab-server.mts") + 1];
const marker = { version: 1, url: `http://127.0.0.1:${port}`, token: "secret", pid: process.pid };
fs.writeFileSync(path.join(library, ".deckwerk-server.json"), JSON.stringify(marker));
http
  .createServer((_request, response) => response.end(`fake deck server ${args.join(" ")}`))
  .listen(port, "127.0.0.1", () => console.log(JSON.stringify({ status: "serving" })));
