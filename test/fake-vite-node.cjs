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
process.on("SIGTERM", () => {
  fs.writeFileSync(path.join(dir, "saved"), "");
  process.exit(0);
});
http
  .createServer((_request, response) => response.end(`fake deck server ${args.join(" ")}`))
  .listen(port, "127.0.0.1", () => console.log(JSON.stringify({ status: "serving" })));
