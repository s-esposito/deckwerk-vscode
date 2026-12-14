# DeckWerk for VS Code

Open a [DeckWerk](https://github.com/vsitzmann/deckwerk) slide deck in a VS Code
editor tab: the full DeckWerk editor, present mode included, with every edit
saved straight into the deck folder. Built for VS Code over Remote-SSH: the
extension and DeckWerk's server run on the remote machine, only the UI is local.

## Setup

1. A DeckWerk source checkout with its dependencies and the browser client built:

   ```bash
   cd <deckwerk> && npm ci && npm run build:collab
   ```

   `npm ci` builds DeckWerk's importer environment (`.venv-import`) on the first
   `python3` (>= 3.10) on PATH. Use one that stays put: not a conda env, which breaks
   the importers when its Python is upgraded. Repeat this step after updating DeckWerk.

2. Settings (on the remote):

   | Setting | Value |
   |---|---|
   | `deckwerk.path` | the DeckWerk checkout |
   | `deckwerk.nodePath` | a folder with Node >= 22's `node`, if `node` on PATH is older |

3. Install: `npm install && npm run package`, then *Extensions › … › Install from
   VSIX…*. For development, open this folder and press F5; `npm test` checks the
   server handling (namespace, bridge, proxy) against a stand-in for DeckWerk's server.

## Use

- Right-click a deck folder (or its `deck.json`) in the Explorer › **Open in DeckWerk**,
  or open a `deck.json` with *Open With… › DeckWerk*.
- The **DeckWerk** icon in the Activity Bar (the sidebar's icon strip) lists the decks
  opened last, to open one again. So do **DeckWerk** in the status bar and
  **DeckWerk: Open Recent…** in the Command Palette.
- **Open in Browser** (editor title bar) opens the same deck in your local browser,
  for true fullscreen presenting and the speaker view, which a webview cannot give.

## How it works

The extension runs DeckWerk's headless collaboration server (`scripts/collab-server.mts`),
one per library (the folder that holds the deck folder), and frames its browser
editor in a webview through VS Code's port forwarding. The server stops 30 s
after its last tab closes, saving open decks first; it is also told to save and stop
if the extension host dies. If the server itself dies, its tabs say so and offer a retry.

The server has no authentication, and a cluster node is shared, so it is never
reachable by other users:

- It runs in a private user + network namespace (`unshare --user --map-root-user --net`),
  so its `127.0.0.1:5800` exists only in there.
- A bridge inside (`src/bridge.ts`) exposes it as a unix socket in a `0700` directory
  under `$TMPDIR/deckwerk-vscode-<uid>/`.
- A proxy in the extension (`src/proxy.ts`) re-exposes that socket on loopback, and admits
  a connection only when the socket on its other end belongs to your uid. VS Code's port
  forwarding runs as you; other users' connections are refused.

Inside the namespace the server runs as uid 0, where Electron refuses its
sandbox, so DeckWerk's offscreen rendering runs with `ELECTRON_DISABLE_SANDBOX=1`.
DeckWerk itself is used as is.

## Caveats

- **The server is the deck's writer.** Don't open the same deck in the desktop app at
  the same time. A second VS Code window reuses the first window's server, which
  stops when that window closes.
- **Agents can edit a deck while its tab is open.** `slide-agent` finds the server through
  `.deckwerk-server.json` and sends its edits there, so they show up in the tab at once
  and merge with yours. It must run on the same machine, as the same user.
- **Edits from other tools** (an editor, git) to `deck.json` / `theme.css` are picked up
  and pushed to the tab. An external write landing within a second of an unsaved edit
  in the tab loses to it; `.versions/` keeps both sides.
- **Network filesystems**: DeckWerk notices external edits through file watching, which
  on Lustre/NFS sees only writes made on the same machine. Don't edit an open deck from
  another node.
- Hosted decks gain `history.jsonl` and `.versions/` (DeckWerk's edit log and
  versions), and their library folder `.deckwerk-server.json` (holds an access token):
  gitignore them if the decks are in a repository.
- While focus is inside the deck tab, keys go to DeckWerk, not to VS Code
  (Ctrl+P etc.); click outside the tab first.

## Troubleshooting

**DeckWerk: Check Setup** (Command Palette, or the status bar menu) tests everything the
server needs, one by one, and says what to do about each problem in *Output › DeckWerk*.

**"DeckWerk's packages do not match…" / "browser client is older than its source"**: the
checkout was updated (`git pull`) but not rebuilt. Decks still open, but may misbehave:
repeat the first setup step.

**"DeckWerk server exited (code 1)"**: the tab shows the server's last output, and
*Output › DeckWerk* all of it. If the reason is "importer failed", the importer environment is broken, usually because the Python it was
built on changed. Rebuild it in the DeckWerk checkout:

```bash
rm -rf .venv-import && npm run setup:importers
```
