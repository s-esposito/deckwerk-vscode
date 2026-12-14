// Runs inside the collab server's private network namespace (see server.ts):
// joins the unix socket the extension connects to with the server's
// 127.0.0.1:<port>, which exists only in that namespace.
//   node bridge.mjs <socket path> <port>
//
// It is also the server's watchdog: fd 3 is a pipe from the extension host, which ends
// when the host dies without stopping us. The server would otherwise run on, orphaned,
// as the writer of its decks; SIGINT to our process group makes it save and exit (see
// `stop` in server.ts). `sh` starts us ignoring SIGINT, hence the explicit exit.
import * as fs from "node:fs";
import * as net from "node:net";

const [socketPath, port] = process.argv.slice(2);

fs.rmSync(socketPath, { force: true });
net
  .createServer((client) => {
    const upstream = net.connect(Number(port), "127.0.0.1");
    client.pipe(upstream).pipe(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  })
  .listen(socketPath);

fs.createReadStream("", { fd: 3 })
  .on("error", () => undefined) // no fd 3: run by hand
  .on("end", () => {
    process.kill(0, "SIGINT");
    process.exit();
  })
  .resume();
