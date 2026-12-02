import * as vscode from 'vscode';
import type { GroupStore } from '../model/GroupStore.ts';
import { displayName, hiddenMembers, type Group } from '../model/types.ts';
import { config } from '../config.ts';
import { HEADER_VIEW_TYPE, isHeaderTab, openUris, delay } from '../tabs/tabs.ts';

/**
 * The closest thing to Chrome's group chip that the extension API allows: a small, script-free
 * webview tab titled with the group name, kept in front of the group's tabs. Activations are
 * reported to the controller, which decides whether they were clicks (toggle the group).
 */
export class HeaderTabs implements vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private cleaningRestored = false;
  /** Groups whose header the user closed; they stay header-less until expanded or edited. */
  private readonly suppressed = new Set<string>();
  private readonly ours = new WeakSet<vscode.WebviewPanel>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly ext: vscode.ExtensionContext;
  private readonly store: GroupStore;
  private readonly onActivate: (groupId: string) => void;
  private readonly isBusy: () => boolean;
  private readonly onRestore: () => void;

  constructor(ext: vscode.ExtensionContext, store: GroupStore, onActivate: (groupId: string) => void, isBusy: () => boolean, onRestore: () => void) {
    this.ext = ext;
    this.store = store;
    this.onActivate = onActivate;
    this.isBusy = isBusy;
    this.onRestore = onRestore;
    this.disposables.push(
      vscode.window.registerWebviewPanelSerializer(HEADER_VIEW_TYPE, {
        deserializeWebviewPanel: async (panel) => this.adopt(panel),
      }),
    );
  }

  /** Group id for a header tab in the tab strip. */
  groupIdForTab(tab: vscode.Tab): string | undefined {
    if (!config().headerTabs || !isHeaderTab(tab)) return undefined;
    for (const [id, panel] of this.panels) {
      if (panel.title === tab.label && panel.viewColumn === tab.group.viewColumn) return id;
    }
    return undefined;
  }

  /** True once every header panel shows up in vscode.window.tabGroups, in its group's split. */
  allVisibleAsTabs(): boolean {
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(isHeaderTab);
    return [...this.panels].every(([id, p]) => {
      const column = this.store.get(id)?.viewColumn ?? p.viewColumn;
      return p.viewColumn === column && tabs.some((t) => t.label === p.title && t.group.viewColumn === column);
    });
  }

  /** Split the group's header tab is in, if it has one. */
  columnOf(groupId: string): number | undefined {
    return config().headerTabs ? this.panels.get(groupId)?.viewColumn : undefined;
  }

  reveal(groupId: string): void {
    const panel = this.panels.get(groupId);
    panel?.reveal(panel.viewColumn, false);
  }

  unsuppress(groupId: string): void {
    this.suppressed.delete(groupId);
  }

  /** Restored tabs can exist before VS Code lazily invokes the serializer. A title
   * shared by two tabs is also ambiguous until both panels have been deserialized. */
  private pendingTabs(): vscode.Tab[] {
    return vscode.window.tabGroups.all.flatMap((pane) => {
      const headers = pane.tabs.filter(isHeaderTab);
      return headers.filter((tab) => !this.groupIdForTab(tab) || headers.filter((other) => other.label === tab.label).length > 1);
    });
  }

  hasPendingRestore(): boolean { return this.pendingTabs().length > 0; }

  /** Hydrate restored webviews before sync creates anything. Called only while the
   * controller is busy, with the original real editor focus captured by the caller. */
  async reconcileRestored(focusSplit: (column: number) => Promise<boolean>): Promise<boolean> {
    if (!config().headerTabs) {
      // Compact mode must not hydrate dormant headers or leave a placeholder behind.
      const tabs = vscode.window.tabGroups.all.flatMap(pane => pane.tabs.filter(isHeaderTab));
      for (const [id, panel] of this.panels) this.close(id, panel);
      this.cleaningRestored = true;
      try {
        const remaining = vscode.window.tabGroups.all.flatMap(pane => pane.tabs.filter(isHeaderTab));
        if (remaining.length) await vscode.window.tabGroups.close(remaining, true);
      } finally { this.cleaningRestored = false; }
      return tabs.length > 0;
    }
    const pending = this.pendingTabs();
    if (!pending.length) return false;
    let changed = false;
    for (const tab of pending) {
      if (!this.pendingTabs().includes(tab)) continue;
      const column = tab.group.viewColumn;
      if (!(await focusSplit(column))) continue;
      const pane = vscode.window.tabGroups.activeTabGroup;
      const index = pane.tabs.indexOf(tab);
      if (index < 0 || !isHeaderTab(pane.tabs[index])) continue;
      changed = true;
      // A background restored webview is not deserialized until it is shown.
      await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', index);
      for (let i = 0; i < 20 && this.pendingTabs().includes(tab); i++) {
        // If this is our actual registered panel, leave it intact; another tab
        // with the same label will be processed separately.
        if ([...this.panels.values()].some((panel) => panel.active && panel.title === tab.label && panel.viewColumn === column)) break;
        await delay(25);
      }
      // A stale/unclaimed synthetic header that failed to deserialize must not
      // remain beside a working header. Never close a real editor or a managed panel.
      if (this.pendingTabs().includes(tab) && vscode.window.tabGroups.activeTabGroup.activeTab === tab &&
          ![...this.panels.values()].some((panel) => panel.active && panel.title === tab.label && panel.viewColumn === column)) {
        this.cleaningRestored = true;
        try { await vscode.window.tabGroups.close(tab, true); } finally { this.cleaningRestored = false; }
      }
    }
    return changed;
  }

  /** Creates, updates, moves and removes header tabs to match the store. Returns true if a header was created or moved. */
  sync(): boolean {
    const wanted = this.wanted();
    for (const [id, panel] of this.panels) {
      if (!wanted.has(id)) this.close(id, panel);
    }
    for (const id of this.suppressed) {
      if (!this.store.get(id)) this.suppressed.delete(id);
    }
    const groups = [...wanted.values()];
    const titles = this.titles(groups);
    const legacy = this.titles(groups, true);
    let created = false;
    for (const g of wanted.values()) {
      const title = titles.get(g.id)!;
      let panel = this.panels.get(g.id);
      if (!panel) {
        // An inactive restored tab may still be waiting for its serializer.
        // Do not create a second header while that tab is present in the workbench.
        if (this.pendingTabs().some((tab) => tab.label === title || tab.label === legacy.get(g.id))) continue;
        panel = vscode.window.createWebviewPanel(
          HEADER_VIEW_TYPE,
          title,
          { viewColumn: g.viewColumn, preserveFocus: true },
          { enableScripts: false, enableFindWidget: false, enableCommandUris: ['tabNest.toggleHeader'] },
        );
        this.attach(g.id, panel);
        created = true;
      }
      else if (panel.viewColumn !== undefined && panel.viewColumn !== g.viewColumn) {
        // The group moved to another split; the header follows.
        panel.reveal(g.viewColumn, true);
        created = true;
      }
      if (panel.title !== title) panel.title = title;
      this.render(panel, g);
    }
    return created;
  }

  dispose(): void {
    for (const [id, panel] of this.panels) this.close(id, panel);
    this.disposables.forEach((d) => d.dispose());
  }

  private wanted(): Map<string, Group> {
    const wanted = new Map<string, Group>();
    if (!config().headerTabs) return wanted;
    const open = openUris();
    for (const g of this.store.all()) {
      if (this.suppressed.has(g.id)) continue;
      if (g.collapsed || g.members.some((m) => open.has(m)) || g.members.length) wanted.set(g.id, g);
    }
    return wanted;
  }

  /** Tab titles must be unique so header tabs can be matched back to their group. */
  private titles(groups: Group[], legacy = false): Map<string, string> {
    const out = new Map<string, string>();
    const seen = new Set<string>();
    for (const g of groups) {
      const prefix = legacy ? `${g.collapsed ? '▸' : '▾'} ` : '';
      const base = `${prefix}${displayName(g)}${g.collapsed ? ` (${hiddenMembers(g).length})` : ''}`;
      let title = base;
      for (let i = 2; seen.has(title); i++) title = `${base} #${i}`;
      seen.add(title);
      out.set(g.id, title);
    }
    return out;
  }

  private adopt(panel: vscode.WebviewPanel): void {
    const wanted = this.wanted();
    const groups = [...wanted.values()];
    const titles = this.titles(groups);
    // Adopt headers from earlier versions too: they stored the arrow in the title.
    // Keep the same panel/group rather than closing and recreating it on upgrade.
    const legacyTitles = this.titles(groups, true);
    const candidates = groups.filter((g) => !this.panels.has(g.id));
    const match = candidates.find((g) => titles.get(g.id) === panel.title)
      ?? candidates.find((g) => legacyTitles.get(g.id) === panel.title);
    if (!match) {
      this.ours.add(panel);
      panel.dispose();
      this.onRestore();
      return;
    }
    panel.webview.options = { enableScripts: false, enableCommandUris: ['tabNest.toggleHeader'] };
    panel.title = titles.get(match.id)!;
    this.attach(match.id, panel);
    this.render(panel, match);
    this.onRestore();
  }

  private attach(groupId: string, panel: vscode.WebviewPanel): void {
    this.panels.set(groupId, panel);
    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active && !this.isBusy()) this.onActivate(groupId);
    });
    panel.onDidDispose(() => {
      // Only disposal of the current owner may suppress the group header.
      if (this.panels.get(groupId) !== panel) return;
      this.panels.delete(groupId);
      if (!this.cleaningRestored && !this.ours.has(panel) && this.store.get(groupId)) this.suppressed.add(groupId);
    });
  }

  private close(groupId: string, panel: vscode.WebviewPanel): void {
    this.ours.add(panel);
    this.panels.delete(groupId);
    panel.dispose();
  }

  private render(panel: vscode.WebviewPanel, g: Group): void {
    const state = g.collapsed ? 'collapsed' : 'expanded';
    panel.iconPath = {
      light: vscode.Uri.joinPath(this.ext.extensionUri, 'media', 'headers', `${g.color}-${state}-light.svg`),
      dark: vscode.Uri.joinPath(this.ext.extensionUri, 'media', 'headers', `${g.color}-${state}-dark.svg`),
    };
    const html = headerHtml(g);
    if (panel.webview.html !== html) panel.webview.html = html;
  }
}

function headerHtml(g: Group): string {
  const name = escapeHtml(displayName(g));
  const action = g.collapsed ? 'Expand' : 'Collapse';
  const uri = 'command:tabNest.toggleHeader?' + encodeURIComponent(JSON.stringify([g.id]));
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-descriptionForeground); display: grid; place-items: center; height: 100vh; margin: 0; }
  a { color: var(--vscode-textLink-foreground); font-size: 12px; }
</style></head>
<body><a href="${uri}">${action} ${name}</a></body></html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
