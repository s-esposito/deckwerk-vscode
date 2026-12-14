import * as vscode from "vscode";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// The decks opened last, newest first, remembered across windows.

const KEY = "recentDecks";
const MAX = 15;

export class RecentDecks {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly store: vscode.Memento) {}

  /** The decks that still exist. One that is missing is kept, as its disk may only be unmounted. */
  list(): string[] {
    return this.all().filter((dir) => fs.existsSync(path.join(dir, "deck.json")));
  }

  async add(deckDir: string): Promise<void> {
    const same = realPath(deckDir);
    const others = this.all().filter((dir) => realPath(dir) !== same);
    await this.store.update(KEY, [deckDir, ...others].slice(0, MAX));
    this.changed.fire();
  }

  async remove(deckDir: string): Promise<void> {
    await this.store.update(KEY, this.all().filter((dir) => dir !== deckDir));
    this.changed.fire();
  }

  private all(): string[] {
    return this.store.get<string[]>(KEY, []);
  }
}

function realPath(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

/** The sidebar's list of recent decks; an element is a deck folder. Its buttons are in package.json. */
export function createRecentView(recent: RecentDecks): vscode.Disposable {
  // Also when it is shown again: another window may have opened decks, or one may be gone.
  const refresh = new vscode.EventEmitter<void>();
  const view = vscode.window.createTreeView<string>("deckwerk.recent", {
    treeDataProvider: {
      onDidChangeTreeData: refresh.event,
      getChildren: (parent) => (parent ? [] : recent.list()),
      getTreeItem: (deckDir) => ({
        label: path.basename(deckDir),
        description: tildify(path.dirname(deckDir)),
        tooltip: deckDir,
        iconPath: new vscode.ThemeIcon("preview"),
        contextValue: "deck",
        command: { command: "deckwerk.open", title: "Open in DeckWerk", arguments: [vscode.Uri.file(deckDir)] },
      }),
    },
  });
  return vscode.Disposable.from(
    view,
    refresh,
    recent.onDidChange(() => refresh.fire()),
    view.onDidChangeVisibility(({ visible }) => visible && refresh.fire()),
  );
}

interface Item extends vscode.QuickPickItem {
  deckDir?: string;
  run?: () => unknown;
}

/** The DeckWerk menu: recent decks to open again, then the other commands. */
export function showMenu(
  recent: RecentDecks,
  actions: { open: (deckDir: string) => void; browse: () => unknown; checkSetup: () => unknown },
): void {
  const forget: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon("close"),
    tooltip: "Remove from Recent Decks",
  };
  const items = (): Item[] => [
    { label: "recent decks", kind: vscode.QuickPickItemKind.Separator },
    ...recent.list().map((deckDir) => ({
      label: `$(preview) ${path.basename(deckDir)}`,
      description: tildify(path.dirname(deckDir)),
      buttons: [forget],
      deckDir,
      run: () => actions.open(deckDir),
    })),
    { label: "", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(folder-opened) Open Deck…", run: actions.browse },
    { label: "$(checklist) Check Setup", run: actions.checkSetup },
  ];

  const menu = vscode.window.createQuickPick<Item>();
  menu.title = "DeckWerk";
  menu.placeholder = "Open a recent deck";
  menu.matchOnDescription = true;
  menu.items = items();
  menu.onDidTriggerItemButton(async ({ item }) => {
    if (item.deckDir) await recent.remove(item.deckDir);
    menu.items = items();
  });
  menu.onDidAccept(() => {
    const [item] = menu.selectedItems;
    menu.hide();
    void item?.run?.();
  });
  menu.onDidHide(() => menu.dispose());
  menu.show();
}

function tildify(dir: string): string {
  const home = os.homedir();
  return dir === home || dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir;
}
