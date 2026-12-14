import * as vscode from "vscode";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ServerPool } from "./server";

// A deck in an editor tab: the webview frames DeckWerk's own browser editor,
// served by the library's collab server (server.ts) through VS Code's port
// forwarding. Every edit is the server's, saved straight into the deck folder.

/** The browser URL of each open deck tab, for "Open in Browser". */
const deckUrls = new Map<vscode.WebviewPanel, vscode.Uri>();

export async function showDeck(panel: vscode.WebviewPanel, deckDir: string, pool: ServerPool): Promise<void> {
  // The real path: a library reached through a symlink must not get a second server.
  const real = fs.realpathSync(deckDir);
  const root = path.dirname(real);
  const deckId = path.basename(real);
  panel.webview.options = { enableScripts: true };

  let held = false; // this tab counts as a user of the library's server
  let loading = false;
  let closed = false;

  const load = async () => {
    if (held || loading || closed) return;
    loading = true;
    panel.webview.html = message(`Starting DeckWerk for ${deckId}…`);
    try {
      const port = await pool.acquire(root);
      if (closed) return pool.release(root);
      held = true;
      const external = await vscode.env.asExternalUri(vscode.Uri.parse(`http://localhost:${port}/`));
      const url = external.with({
        query: `deck=${encodeURIComponent(deckId)}&name=${encodeURIComponent(os.userInfo().username)}`,
      });
      deckUrls.set(panel, url);
      panel.webview.html = frame(url);
    } catch (err) {
      if (held) pool.release(root);
      held = false;
      if (!closed) fail(err instanceof Error ? err.message : String(err));
    } finally {
      loading = false;
    }
  };

  /** `text`: what happened, then any detail on further lines. */
  const fail = (text: string) => {
    panel.webview.html = message(text);
    void vscode.window
      .showErrorMessage(`DeckWerk: ${text.split("\n")[0]}`, "Retry", "Show Output")
      .then((choice) => {
        if (choice === "Show Output") pool.showLog();
        if (choice === "Retry") void load();
      });
  };

  const exits = pool.onDidExit((exited) => {
    if (exited !== root || !held) return;
    held = false;
    deckUrls.delete(panel);
    pool.release(root);
    fail("The DeckWerk server stopped unexpectedly.\nEdits it had saved are in the deck folder.");
  });
  panel.onDidDispose(() => {
    closed = true;
    exits.dispose();
    deckUrls.delete(panel);
    if (held) pool.release(root);
  });
  await load();
}

export function activeDeckUrl(): vscode.Uri | undefined {
  for (const [panel, url] of deckUrls) if (panel.active) return url;
  return undefined;
}

function frame(url: vscode.Uri): string {
  const src = url.toString(true);
  const origin = `${url.scheme}://${url.authority}`;
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${origin}; style-src 'unsafe-inline';" />
  <style>html, body, iframe { margin: 0; padding: 0; border: 0; width: 100%; height: 100%; overflow: hidden; }</style>
</head>
<body>
  <iframe src="${escapeHtml(src)}" allow="clipboard-read; clipboard-write; autoplay; fullscreen"></iframe>
</body>
</html>`;
}

function message(text: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  <style>body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 2em; white-space: pre-wrap; }</style>
</head>
<body><p>${escapeHtml(text)}</p></body>
</html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}
