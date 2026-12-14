import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import { activeDeckUrl, showDeck } from "./panel";
import { RecentDecks, createRecentView, showMenu } from "./recent";
import { ServerPool } from "./server";
import { checkSetup } from "./setup";

let pool: ServerPool | undefined;

export function activate(context: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel("DeckWerk");
  pool = new ServerPool(context.extensionPath, log);
  const servers = pool;
  const recent = new RecentDecks(context.globalState);

  const openDeck = (deckDir: string) => {
    if (!fs.existsSync(path.join(deckDir, "deck.json"))) {
      void vscode.window.showErrorMessage(`DeckWerk: ${deckDir} is not a deck (no deck.json).`);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "deckwerk.panel",
      path.basename(deckDir),
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    void recent.add(deckDir);
    void showDeck(panel, deckDir, servers);
  };

  const browse = async () => {
    const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, openLabel: "Open in DeckWerk" });
    if (picked?.[0]) openDeck(picked[0].fsPath);
  };

  const menuButton = vscode.window.createStatusBarItem("deckwerk.menu", vscode.StatusBarAlignment.Right);
  menuButton.name = "DeckWerk";
  menuButton.text = "$(preview) DeckWerk";
  menuButton.tooltip = "Open a recent deck";
  menuButton.command = "deckwerk.openRecent";
  menuButton.show();

  // "Open With… › DeckWerk" on a deck.json.
  const deckEditor: vscode.CustomReadonlyEditorProvider = {
    openCustomDocument: (uri) => ({ uri, dispose: () => {} }),
    resolveCustomEditor: (document, panel) => {
      const deckDir = path.dirname(document.uri.fsPath);
      void recent.add(deckDir);
      return showDeck(panel, deckDir, servers);
    },
  };

  context.subscriptions.push(
    log,
    menuButton,
    createRecentView(recent),
    vscode.window.registerCustomEditorProvider("deckwerk.deck", deckEditor, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: true,
    }),
    // Explorer: a deck folder, or its deck.json.
    vscode.commands.registerCommand("deckwerk.open", (uri?: vscode.Uri) => {
      // From the Command Palette there is no uri: the deck.json being edited, else ask.
      const active = vscode.window.activeTextEditor?.document.uri;
      const target = uri ?? (active && path.basename(active.fsPath) === "deck.json" ? active : undefined);
      if (!target) return browse();
      openDeck(path.basename(target.fsPath) === "deck.json" ? path.dirname(target.fsPath) : target.fsPath);
    }),
    vscode.commands.registerCommand("deckwerk.browse", browse),
    vscode.commands.registerCommand("deckwerk.removeRecent", (deckDir: string) => recent.remove(deckDir)),
    vscode.commands.registerCommand("deckwerk.openRecent", () =>
      showMenu(recent, { open: openDeck, browse, checkSetup: () => reportSetup(log) }),
    ),
    vscode.commands.registerCommand("deckwerk.checkSetup", () => reportSetup(log)),
    vscode.commands.registerCommand("deckwerk.openInBrowser", () => {
      const url = activeDeckUrl();
      if (url) void vscode.env.openExternal(url);
    }),
  );
}

/** "Check Setup": the details go to the output channel, the verdict to a notification. */
async function reportSetup(log: vscode.OutputChannel): Promise<void> {
  const checks = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "DeckWerk: checking the setup…" },
    checkSetup,
  );
  log.appendLine("[deckwerk] setup check");
  for (const { name, problem } of checks) {
    log.appendLine(`  ${problem ? "✗" : "✓"} ${name}`);
    if (problem) log.appendLine(problem.replace(/^/gm, "      "));
  }
  const failed = checks.filter((check) => check.problem).map((check) => check.name);
  if (!failed.length) {
    void vscode.window.showInformationMessage("DeckWerk: the setup is fine.");
    return;
  }
  log.show(true);
  void vscode.window.showErrorMessage(`DeckWerk: setup problems with: ${failed.join(", ")}. See Output › DeckWerk.`);
}

export async function deactivate() {
  await pool?.dispose();
}
