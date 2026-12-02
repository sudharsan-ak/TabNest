import * as vscode from 'vscode';
import type { GroupSnapshot, GroupStore } from './model/GroupStore.ts';
import { displayName, visibleMembers, hiddenMembers, type Group, type GroupColor, type SavedGroup, type GroupAnchor } from './model/types.ts';
import { computeTargetOrder, planMoves, reconcilePositions, placeGroupAtAnchor, type OrderItem } from './model/ordering.ts';
import { HEADER_SETTLE_MS, isHeaderClick, neighborIndex } from './model/headerClick.ts';
import { planSplits, type OutsidePolicy } from './model/splits.ts';
import { config } from './config.ts';
import { allTabs, delay, isHeaderTab, openUris, tabUri, tabsFor } from './tabs/tabs.ts';
import { HeaderTabs } from './topbar/HeaderTabs.ts';

/** Puts back what an ungroup or close did. Safe to call more than once. */
export type Undo = () => Promise<void>;

interface TabId {
  uri?: string;
  headerOf?: string;
  label: string;
}

const FOCUS_SPLIT = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'].map(
  (n) => `workbench.action.focus${n}EditorGroup`,
);

interface StripItem extends OrderItem {
  uri?: string;
}

/**
 * Keeps the editor tab strip in line with the GroupStore: header tabs, contiguous groups,
 * collapse/expand, and Chrome-like membership changes when tabs are dragged around.
 */
export class Controller implements vscode.Disposable {
  readonly headers: HeaderTabs;
  private readonly store: GroupStore;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly lastLayout = new Map<number, string>();
  private busy = 0;
  private readonly transitioning = new Set<string>();
  private previousGroupId: string | undefined;
  private readonly lastRealTab = new Map<number, TabId>();
  private ticking = false;
  private disposed = false;
  private restoring = true;
  private startupGuardUntil = 0;
  private headerTimer: ReturnType<typeof setTimeout> | undefined;
  private lastHeaderActivation: string | undefined;
  readonly ready: Promise<void>;
  /** Set when membership changed through a command; the tab strip isn't a user drag then. */
  private membershipChanged = false;
  private reconciling = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Last time a tab opened or closed by the user's doing (not ours). */
  private lastStructuralChange = 0;
  /** Latest header activation awaiting a click/not-a-click verdict. */
  private pendingHeader: { groupId: string; at: number } | undefined;

  constructor(ext: vscode.ExtensionContext, store: GroupStore) {
    this.store = store;
    this.headers = new HeaderTabs(ext, store, (id) => this.onHeaderActivated(id), () => this.busy > 0 || this.restoring, () => this.schedule());
    this.disposables.push(
      this.headers,
      vscode.window.tabGroups.onDidChangeTabs((e) => this.onTabsChanged(e)),
      vscode.window.tabGroups.onDidChangeTabGroups(() => {
        this.updateNavigationContext();
        if (!this.busy) this.observeActiveTab();
        this.schedule();
      }),
      vscode.workspace.onDidRenameFiles((e) => {
        for (const f of e.files) store.replaceUri(f.oldUri.toString(), f.newUri.toString());
      }),
      store.onChange(() => {
        if (!this.reconciling) this.membershipChanged = true;
        this.schedule();
      }),
    );
    this.updateNavigationContext();
    this.ready = this.restoreSession().catch((error: unknown) => {
      void vscode.window.showWarningMessage(`TabNest could not fully restore the session: ${String(error)}`);
    }).finally(() => {
      this.restoring = false;
      this.startupGuardUntil = Date.now() + 1200;
      this.rememberActive();
      this.schedule();
    });
    this.disposables.push(vscode.window.onDidChangeActiveTextEditor(() => { if (!this.busy) this.observeActiveTab(); }));
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    clearTimeout(this.headerTimer);
    this.disposables.forEach((d) => d.dispose());
  }

  // ---------- queries ----------

  /** Group of the active tab (file tab or header tab). */
  activeGroup(): Group | undefined {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (!tab) return undefined;
    const headerOf = this.headers.groupIdForTab(tab);
    if (headerOf) return this.store.get(headerOf);
    const uri = tabUri(tab);
    return uri ? this.store.groupOf(uri.toString()) : undefined;
  }

  // ---------- group operations ----------

  createGroup(uris: string[], init: { name: string; color: GroupColor; id?: string }): Group {
    this.rememberActive();
    const viewColumn = this.columnOf(uris) ?? vscode.window.tabGroups.activeTabGroup.viewColumn;
    return this.store.create({ ...init, uris, viewColumn });
  }

  /** Adds tabs to a group, opening or closing them so they match the group's collapsed state. */
  async addToGroup(groupId: string, uris: string[], index?: number): Promise<void> {
    await this.ready;
    const g = this.store.get(groupId);
    if (!g) return;
    this.headers.unsuppress(groupId);
    const home = vscode.window.tabGroups.activeTabGroup.viewColumn;
    const shown = this.captureShown();
    const wasHidden = this.hiddenUris();
    // Adding to a collapsed group expands it instead of unexpectedly closing an editor.
    if (g.collapsed) await this.expand(groupId, false);
    if (g.collapsed) return;
    await this.withBusy(async () => {
      await this.openAll(uris.filter((u) => wasHidden.has(u) || !openUris().has(u)), g.viewColumn, true);
      this.store.addMembers(groupId, uris.filter((u) => openUris().has(u)), index);
      await this.restoreShown(shown, home);
    });
  }

  /** Ungroups tabs; tabs that were hidden in a collapsed group are reopened. */
  async removeFromGroup(uris: string[]): Promise<void> {
    const hidden = this.hiddenUris();
    await this.withBusy(async () => {
      this.store.removeMembers(uris);
      await this.openAll(uris.filter((u) => hidden.has(u)), undefined, true);
    });
  }

  private memberTabs(g: Group): vscode.Tab[] {
    return tabsFor(g.members).filter((t) => t.group.viewColumn === g.viewColumn);
  }

  /** Remember the position between real tabs before the last member disappears. */
  private captureAnchor(g: Group): GroupAnchor | undefined {
    const pane = this.split(g.viewColumn);
    if (!pane) return undefined;
    const real = pane.tabs.filter(t => !isHeaderTab(t) && !t.isPinned);
    const member = (t: vscode.Tab) => g.members.includes(tabUri(t)?.toString() ?? '');
    const first = real.findIndex(member);
    if (first < 0) return undefined;
    const last = real.map(member).lastIndexOf(true);
    const before = real.slice(0, first).reverse().find(t => tabUri(t));
    const after = real.slice(last + 1).find(t => tabUri(t));
    return {before:before && tabUri(before)?.toString(),after:after && tabUri(after)?.toString(),index:real.slice(0,first).filter(t=>!member(t)).length};
  }

  /** If a compact group's pane vanished when its last editor closed, use a surviving pane. */
  private ensureHome(g: Group): void {
    if (config().compact && !this.split(g.viewColumn)) {
      this.store.update(g.id,{viewColumn:vscode.window.tabGroups.activeTabGroup.viewColumn});
    }
  }

  /** Mode switches are layout changes, never a drag that can detach members. */
  configurationChanged(): void {
    this.membershipChanged = true;
    this.schedule();
  }

  /** Actual visible URIs, scoped to this group's own editor pane. */
  private openMemberUris(g: Group): string[] {
    return this.memberTabs(g).map((t) => tabUri(t)!.toString());
  }

  isMemberVisible(groupId: string, uri: string): boolean {
    const g = this.store.get(groupId);
    return !!g && this.openMemberUris(g).includes(uri);
  }

  /** A context-menu selection opens exactly one member, without triggering auto-expand. */
  async openMember(groupId: string, uri: string): Promise<void> {
    await this.ready;
    while (this.busy || this.ticking) { if (this.disposed) return; await delay(25); }
    if (this.disposed) return;
    const g = this.store.get(groupId);
    if (!g || !g.members.includes(uri)) return;
    this.headers.unsuppress(groupId);
    await this.withBusy(async () => {
      this.ensureHome(g);
      // Activate an existing tab in-place. Only open a resource if it is not in the target pane.
      if (this.openMemberUris(g).includes(uri)) {
        if (await this.focusSplit(g.viewColumn)) await this.activate({uri,label:''});
      } else {
        await this.openAll([uri], g.viewColumn, false);
      }
      if (!this.openMemberUris(g).includes(uri)) return;
      if (g.collapsed) this.store.setVisibleMembers(g.id, this.openMemberUris(g));
      this.store.rememberActive(g.id, uri);
      if (this.headers.sync()) await this.headersSettled();
      if (config().reorder && await this.focusSplit(g.viewColumn)) await this.orderActiveGroup(g);
      if (await this.focusSplit(g.viewColumn)) await this.activate({uri,label:''});
      await this.focusAwayFromHeader();
    });
  }

  private async canClose(tabs: vscode.Tab[], g: Group): Promise<boolean> {
    const dirty = tabs.filter((t) => t.isDirty);
    if (!dirty.length) return true;
    if (config().unsavedChanges === 'block') {
      void vscode.window.showWarningMessage(`TabNest: "${displayName(g)}" has unsaved changes. Save them before closing or collapsing.`);
      return false;
    }
    const choice = await vscode.window.showWarningMessage(
      `Save ${dirty.length} modified tab(s) in "${displayName(g)}" before closing?`,
      { modal: true }, 'Save and Continue',
    );
    if (choice !== 'Save and Continue') return false;
    for (const t of dirty) {
      const uri = tabUri(t);
      if (!uri || !(await vscode.workspace.save(uri))) return false;
    }
    return !this.memberTabs(g).some((t) => t.isDirty);
  }

  /** Commit collapsed state only after VS Code confirms that every member tab closed. */
  async collapse(groupId: string): Promise<void> {
    await this.ready;
    while (this.busy || this.ticking) { if (this.disposed) return; await delay(25); }
    if (this.disposed) return;
    const g = this.store.get(groupId);
    if (!g || (g.collapsed && !this.memberTabs(g).length) || this.transitioning.has(groupId)) return;
    this.transitioning.add(groupId);
    try {
      await this.withBusy(async () => {
        const home = vscode.window.tabGroups.activeTabGroup.viewColumn;
        const shown = this.captureShown();
        if (!(await this.canClose(this.memberTabs(g), g))) {
          await this.restoreShown(shown, home);
          return;
        }
        const tabs = this.memberTabs(g);
        if (tabs.some((t) => t.isDirty)) { await this.restoreShown(shown, home); return; }
        const anchor = this.captureAnchor(g) ?? g.anchor;
        const ordered = tabs.map((t) => tabUri(t)!.toString());
        const pinned = [...new Set([...(g.pinnedMembers ?? []).filter((u) => !ordered.includes(u)), ...tabs.filter((t) => t.isPinned).map((t) => tabUri(t)!.toString())])];
        this.headers.unsuppress(groupId);
        const ok = !tabs.length || await vscode.window.tabGroups.close(tabs, true);
        if (!ok || this.memberTabs(g).length) {
          await this.openAll(ordered.filter((u) => !this.memberTabs(g).some(t => tabUri(t)?.toString() === u)), g.viewColumn, true);
          await this.restorePins({...g, pinnedMembers:pinned});
          if (g.collapsed) this.store.setVisibleMembers(g.id, this.openMemberUris(g));
          await this.restoreShown(shown, home);
          void vscode.window.showWarningMessage('TabNest: collapse was cancelled; the group remains expanded.');
          return;
        }
        this.store.update(groupId, { collapsed: true, visibleMembers: [], members: g.collapsed ? [...g.members] : [...ordered, ...g.members.filter((u) => !ordered.includes(u))], pinnedMembers: pinned, anchor });
        this.headers.sync();
        await this.restoreShown(shown, home);
        await this.focusAwayFromHeader();
      });
    } finally { this.transitioning.delete(groupId); }
  }

  async expand(groupId: string, focus = true): Promise<void> {
    await this.ready;
    while (this.busy || this.ticking) { if (this.disposed) return; await delay(25); }
    if (this.disposed) return;
    const g = this.store.get(groupId);
    if (!g || !g.collapsed || this.transitioning.has(groupId)) return;
    this.transitioning.add(groupId);
    try {
      await this.withBusy(async () => {
        const home = vscode.window.tabGroups.activeTabGroup.viewColumn;
        const shown = this.captureShown();
        this.ensureHome(g);
        const visibleBefore = new Set(this.openMemberUris(g));
        if (config().compact && visibleBefore.size) {
          const anchor = this.captureAnchor(g);
          if (anchor) this.store.update(g.id,{anchor});
        }
        const previous = shown.get(g.viewColumn)?.uri;
        const keep = previous && visibleBefore.has(previous) ? previous : undefined;
        this.headers.unsuppress(groupId);
        this.headers.reveal(groupId);
        const existing = await this.existing(g.members.filter((u) => !visibleBefore.has(u)));
        await this.openAll(existing.filter((u) => !this.memberTabs(g).some((t) => tabUri(t)?.toString() === u)), g.viewColumn, false);
        this.store.update(groupId, { collapsed: false, visibleMembers: undefined });
        if (this.headers.sync()) await this.headersSettled();
        if (config().reorder && await this.focusSplit(g.viewColumn)) await this.orderActiveGroup(g);
        await this.restorePins(g);
        const active = keep ?? g.members.find((u) => this.openMemberUris(g).includes(u));
        if (active && focus && await this.focusSplit(g.viewColumn)) await this.activate({uri:active,label:''});
        else await this.restoreShown(shown, home);
        await this.focusAwayFromHeader();
      });
    } finally { this.transitioning.delete(groupId); }
  }

  async toggle(groupId: string): Promise<void> {
    const g = this.store.get(groupId);
    if (g?.collapsed) await this.expand(groupId);
    else if (g) await this.collapse(groupId);
  }

  async collapseAll(exceptId?: string): Promise<void> {
    for (const g of [...this.store.all()]) {
      if (g.id !== exceptId) await this.collapse(g.id);
    }
  }

  async expandAll(): Promise<void> {
    for (const g of [...this.store.all()]) await this.expand(g.id, false);
  }

  /** Switch to a group: expand it if needed and show its first tab. */
  async focusGroup(groupId: string): Promise<void> {
    const g = this.store.get(groupId);
    if (!g) return;
    if (g.collapsed) await this.expand(groupId);
    else if (g.members[0]) await this.reveal(g.members[0], g.viewColumn);
  }

  /** Removes the group and keeps its tabs open. Returns the undo, which is also offered in a notification. */
  async ungroup(groupId: string): Promise<Undo | undefined> {
    await this.ready;
    const g = this.store.get(groupId);
    if (!g) return undefined;
    const snaps = this.store.snapshot([groupId]);
    if (g.collapsed) await this.expand(groupId, false);
    if (g.collapsed) return undefined;
    this.store.remove(groupId);
    return this.offerUndo(`Ungrouped "${displayName(g)}".`, snaps);
  }

  /** Closes the group's tabs and removes it only after a successful close. */
  async closeGroup(groupId: string): Promise<Undo | undefined> {
    await this.ready;
    while (this.busy || this.ticking) { if (this.disposed) return; await delay(25); }
    if (this.disposed) return;
    const g = this.store.get(groupId);
    if (!g || this.transitioning.has(groupId)) return undefined;
    this.transitioning.add(groupId);
    try {
      return await this.withBusy(async () => {
        const snaps = this.store.snapshot([groupId]);
        if (!(await this.canClose(this.memberTabs(g), g))) return undefined;
        const tabs = this.memberTabs(g);
        if (tabs.some((t) => t.isDirty)) return undefined;
        const ok = !tabs.length || await vscode.window.tabGroups.close(tabs, true);
        if (!ok || this.memberTabs(g).length) {
          const wanted = visibleMembers(g);
          await this.openAll(wanted.filter((u) => !this.openMemberUris(g).includes(u)), g.viewColumn, true);
          if (g.collapsed) this.store.setVisibleMembers(g.id, this.openMemberUris(g));
          return undefined;
        }
        this.store.remove(groupId);
        return this.offerUndo(`Closed "${displayName(g)}" (${g.members.length} tabs).`, snaps);
      });
    } finally { this.transitioning.delete(groupId); }
  }

  /** Ungroups every group; tabs hidden in collapsed groups are reopened. Undo collapses them again. */
  async ungroupAll(): Promise<Undo | undefined> {
    const groups = this.store.all();
    if (!groups.length) return undefined;
    const snaps = this.store.snapshot(groups.map((g) => g.id));
    await this.removeFromGroup(groups.flatMap((g) => g.members));
    const n = snaps.length;
    return this.offerUndo(`Ungrouped ${n} group${n === 1 ? '' : 's'}.`, snaps);
  }

  /** Shows `message` with an Undo button and returns the same undo for programmatic use (tests). */
  private offerUndo(message: string, snaps: GroupSnapshot[]): Undo {
    let done = false;
    const undo: Undo = async () => {
      if (done) return;
      done = true;
      await this.restoreGroups(snaps);
    };
    void vscode.window.showInformationMessage(message, 'Undo').then((choice) => (choice === 'Undo' ? undo() : undefined));
    return undo;
  }

  /**
   * Brings removed groups back: expanded groups get their tabs reopened (files that no longer exist
   * are dropped), collapsed groups get their tabs closed again.
   */
  private async restoreGroups(snaps: GroupSnapshot[]): Promise<void> {
    await this.ready;
    while (this.busy || this.ticking) { if (this.disposed) return; await delay(25); }
    if (this.disposed) return;
    await this.withBusy(async () => {
      const home = vscode.window.tabGroups.activeTabGroup.viewColumn;
      const shown = this.captureShown();
      const valid: GroupSnapshot[] = [];
      for (const s of snaps) {
        if (this.store.get(s.group.id)) continue;
        const members = s.group.collapsed ? s.group.members : await this.existing(s.group.members);
        valid.push({...s, group:{...s.group, members}});
      }
      for (const g of this.store.restore(valid)) {
        this.headers.unsuppress(g.id);
        await this.restoreGroupVisibility(g);
      }
      if (this.headers.sync()) await this.headersSettled();
      if (config().reorder) await this.orderAllSplits();
      await this.restoreShown(shown, home);
    });
  }

  async restoreSaved(snap: SavedGroup): Promise<void> {
    const live = this.store.get(snap.id);
    const existing = await this.existing(snap.uris);
    if (!existing.length) {
      void vscode.window.showWarningMessage(`None of the files in "${displayName(snap)}" exist anymore.`);
      return;
    }
    if (live) {
      await this.addToGroup(live.id, existing);
      await this.focusGroup(live.id);
    } else {
      await this.withBusy(() => this.openAll(existing, undefined, false));
      const g = this.createGroup(existing, { name: snap.name, color: snap.color, id: snap.id });
      await this.focusGroup(g.id);
    }
    const missing = snap.uris.length - existing.length;
    if (missing) void vscode.window.showInformationMessage(`Restored "${displayName(snap)}". ${missing} missing file(s) skipped.`);
  }

  // ---------- event handling ----------

  schedule(): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick().catch((error: unknown) => console.error('TabNest reconcile failed', error)), 120);
  }

  private onTabsChanged(e: vscode.TabChangeEvent): void {
    this.updateNavigationContext();
    if (this.busy || this.restoring) return;
    if (Date.now() < this.startupGuardUntil && (e.opened.length || e.closed.length)) {
      // Late workbench restoration events are not intentional close/open commands.
      this.membershipChanged = true;
      this.schedule();
      return;
    }
    if (e.opened.length || e.closed.length) {
      if (e.closed.some((t) => !isHeaderTab(t))) this.lastStructuralChange = Date.now();
      this.membershipChanged = true; // Opening a file is not a drag operation.
    }
    const previous = this.previousGroupId;
    const open = openUris();
    const gone: string[] = [];
    for (const tab of e.closed) {
      const uri = tabUri(tab)?.toString();
      if (!uri) continue;
      const g = this.store.groupOf(uri);
      if (!g) continue;
      if (g.collapsed) {
        this.store.setVisibleMembers(g.id, this.openMemberUris(g));
      } else if (!open.has(uri)) gone.push(uri);
    }
    if (gone.length) this.store.removeMembers(gone);

    for (const tab of e.opened) {
      const uri = tabUri(tab)?.toString();
      const g = uri ? this.store.groupOf(uri) : undefined;
      if (g?.collapsed && uri) {
        if (g.visibleMembers?.includes(uri)) continue;
        if (config().autoExpandOnOpen) void this.expand(g.id, false);
        else this.store.setVisibleMembers(g.id, this.openMemberUris(g));
      } else if (!g && uri && previous && config().autoAddNewTabs) {
        const target = this.store.get(previous);
        if (target && !target.collapsed && target.viewColumn === tab.group.viewColumn) this.store.addMembers(target.id, [uri]);
      }
    }
    this.observeActiveTab();
    this.schedule();
  }

  /** Run `fn` without its tab changes being read as user actions (header clicks, drags). */
  quietly<T>(fn: () => Thenable<T> | Promise<T> | T): Promise<T> {
    return this.withBusy(fn);
  }

  /**
   * A header tab became active. Decide after a short settle whether it was a click (toggle) or
   * VS Code activating it on its own, e.g. after closing a neighbor (move focus off it so the next
   * real click registers).
   */
  private observeActiveTab(): void {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const id = tab && this.headers.groupIdForTab(tab);
    if (id) {
      this.onHeaderActivated(id);
    } else if (tab && !isHeaderTab(tab)) {
      this.lastHeaderActivation = undefined;
      this.rememberActive();
    }
  }

  private onHeaderActivated(groupId: string): void {
    if (this.disposed || this.restoring || this.busy) return;
    if (Date.now() < this.startupGuardUntil) { this.schedule(); return; }
    if (this.lastHeaderActivation === groupId || this.pendingHeader?.groupId === groupId) return;
    const at = Date.now();
    this.pendingHeader = { groupId, at };
    clearTimeout(this.headerTimer);
    this.headerTimer = setTimeout(() => {
      void this.decideHeaderActivation(groupId, at).catch((error: unknown) => console.error('TabNest header activation failed', error));
    }, HEADER_SETTLE_MS);
  }

  private async decideHeaderActivation(groupId: string, at: number): Promise<void> {
    if (this.pendingHeader?.at !== at || this.pendingHeader.groupId !== groupId) return;
    this.pendingHeader = undefined;
    if (this.disposed || this.busy || this.restoring || Date.now() < this.startupGuardUntil) { this.schedule(); return; }
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const stillActive = !!tab && this.headers.groupIdForTab(tab) === groupId;
    if (!stillActive) return;
    this.lastHeaderActivation = groupId;
    // The tab API exposes activation, not the underlying mouse event. Guard automatic
    // fallback after closing an editor, and coalesce panel/tab notifications.
    if (isHeaderClick({ activatedAt: at, lastStructuralChange: this.lastStructuralChange, stillActive })) {
      await this.toggle(groupId);
    }
    // Also recover from a blocked collapse or a suppressed automatic activation.
    await this.withBusy(() => this.focusAwayFromHeader());
    this.schedule();
  }

  /**
   * Context keys telling keybindings whether next/previous editor would land on a header tab,
   * so those shortcuts can skip it instead (see tabNest.next/previousEditorSkipHeader).
   */
  private updateNavigationContext(): void {
    const flat = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
    const active = flat.findIndex((t) => t.isActive && t.group.isActive);
    const next = neighborIndex(flat.length, active, 1);
    const prev = neighborIndex(flat.length, active, -1);
    const nextIsHeader = next !== undefined && isHeaderTab(flat[next]);
    const prevIsHeader = prev !== undefined && isHeaderTab(flat[prev]);
    if (nextIsHeader !== this.navContext.next) {
      this.navContext.next = nextIsHeader;
      void vscode.commands.executeCommand('setContext', 'tabNest.nextIsHeader', nextIsHeader);
    }
    if (prevIsHeader !== this.navContext.prev) {
      this.navContext.prev = prevIsHeader;
      void vscode.commands.executeCommand('setContext', 'tabNest.prevIsHeader', prevIsHeader);
    }
  }

  private readonly navContext = { next: false, prev: false };

  private async tick(): Promise<void> {
    if (this.disposed) return;
    // A user's header activation takes priority over automatic layout work.
    if (this.busy || this.ticking || this.pendingHeader) { this.schedule(); return; }
    this.ticking = true;
    try {
      if (Date.now() < this.startupGuardUntil) {
        await this.withBusy(async () => {
          const home = vscode.window.tabGroups.activeTabGroup.viewColumn;
          const shown = this.captureShown();
          for (const g of this.store.all()) await this.restoreGroupVisibility(g);
          await this.restoreShown(shown, home);
        });
      }
      // An unhydrated or duplicate header is a restoration artifact, not a user drag.
      const byCommand = this.membershipChanged || this.headers.hasPendingRestore();
      if (config().joinByPosition && !byCommand) {
        this.reconciling = true;
        try { this.reconcileDrags(); } finally { this.reconciling = false; }
      }
      this.membershipChanged = false;
      if (config().reorder) await this.followSplits(byCommand ? 'bring' : config().joinByPosition ? 'leave' : 'keep');
      await this.refreshTabStrip();
      // Dragging visible members or their header can change the pane/membership.
      for (const g of this.store.all()) if (g.collapsed) this.store.setVisibleMembers(g.id, this.openMemberUris(g));
    } finally { this.ticking = false; }
  }

  /** Applies Chrome's drag semantics to tabs the user moved since the last snapshot. */
  private reconcileDrags(): void {
    for (const eg of vscode.window.tabGroups.all) {
      const prev = this.lastLayout.get(eg.viewColumn);
      if (prev === undefined || prev === this.layoutOf(eg)) continue;
      const items = this.stripItems(eg);
      const activeIndex = eg.tabs.findIndex((t) => t.isActive);
      const { leave, join } = reconcilePositions(items, activeIndex >= 0 ? `t${activeIndex}` : undefined);
      const uriOf = (key: string) => items.find((x) => x.key === key)?.uri;
      const leaving = leave.map(uriOf).filter((u): u is string => !!u);
      if (leaving.length) this.store.removeMembers(leaving);
      for (const j of join) {
        const uri = uriOf(j.key);
        if (uri) this.store.addMembers(j.group, [uri]);
      }
    }
  }

  /**
   * Keeps every group in one split: a dragged header takes its members along, members dragged
   * away all together take the header along, and members dragged away alone follow `outside`.
   */
  private async followSplits(outside: OutsidePolicy): Promise<void> {
    const columns = new Map<string, number[]>();
    for (const t of allTabs()) {
      const uri = tabUri(t)?.toString();
      if (uri) columns.set(uri, [...(columns.get(uri) ?? []), t.group.viewColumn]);
    }
    const moves: { uris: string[]; groupId: string }[] = [];
    this.reconciling = true;
    try {
      for (const g of [...this.store.all()]) {
        const plan = planSplits(
          {
            home: g.viewColumn,
            headerColumn: this.headers.columnOf(g.id),
            members: g.members.map((uri) => ({ uri, columns: columns.get(uri) ?? [] })),
          },
          outside,
        );
        if (plan.leave.length) this.store.removeMembers(plan.leave);
        if (plan.home !== g.viewColumn && this.store.get(g.id)) this.store.update(g.id, { viewColumn: plan.home });
        if (plan.bring.length) moves.push({ uris: plan.bring, groupId: g.id });
      }
    } finally {
      this.reconciling = false;
    }
    if (moves.length) await this.withBusy(() => this.moveIntoSplits(moves));
  }

  /** Moves member tabs into their group's split, then puts focus back where it was. */
  private async moveIntoSplits(moves: { uris: string[]; groupId: string }[]): Promise<void> {
    const home = vscode.window.tabGroups.activeTabGroup;
    const homeTab = home.activeTab ? this.identify(home.activeTab) : undefined;
    for (const { uris, groupId } of moves) {
      const g = this.store.get(groupId);
      const target = g && this.split(g.viewColumn);
      if (!target) continue;
      for (const uri of uris) {
        const tab = allTabs().find((t) => tabUri(t)?.toString() === uri && t.group.viewColumn !== target.viewColumn);
        if (!tab || !(await this.focusSplit(tab.group.viewColumn))) continue;
        if (!(await this.activateIndex(tab.group.tabs.indexOf(tab)))) continue;
        await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'group', value: target.viewColumn });
        for (let i = 0; i < 20 && !target.tabs.some((t) => tabUri(t)?.toString() === uri); i++) await delay(25);
        await this.moveAfterGroup(target, uri, groupId);
      }
      // Moving a split's last tab out closes that split and renumbers the ones after it.
      if (this.store.get(groupId)?.viewColumn !== target.viewColumn) {
        this.reconciling = true;
        try {
          this.store.update(groupId, { viewColumn: target.viewColumn });
        } finally {
          this.reconciling = false;
        }
      }
    }
    if (vscode.window.tabGroups.all.includes(home) && (await this.focusSplit(home.viewColumn)) && homeTab) await this.activate(homeTab);
  }

  /** A tab moved into a split lands after the active tab; put it at the end of its group, like Chrome. */
  private async moveAfterGroup(split: vscode.TabGroup, uri: string, groupId: string): Promise<void> {
    const members = new Set(this.store.get(groupId)?.members);
    const tabs = split.tabs;
    const i = tabs.findIndex((t) => tabUri(t)?.toString() === uri);
    let last = -1;
    tabs.forEach((t, j) => {
      const u = tabUri(t)?.toString();
      if (j !== i && (this.headers.groupIdForTab(t) === groupId || (u && members.has(u)))) last = j;
    });
    if (i < 0 || last < 0 || i === last + 1) return;
    const to = i < last ? last : last + 1;
    if (!(await this.activateIndex(i))) return;
    await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'tab', value: to + 1 });
  }

  private async refreshTabStrip(): Promise<void> {
    await this.withBusy(async () => {
      const home = vscode.window.tabGroups.activeTabGroup.viewColumn;
      // What each split shows now; new header panels and reordering both change it.
      const shown = this.captureShown();
      const restored = await this.headers.reconcileRestored((column) => this.focusSplit(column));
      const created = this.headers.sync();
      if (created) await this.headersSettled();
      const moved = config().reorder ? await this.orderAllSplits() : false;
      if (restored || created || moved || isHeaderTabIfPresent(vscode.window.tabGroups.activeTabGroup.activeTab)) await this.restoreShown(shown, home);
    });
  }

  /** Reorders every split so each tab group is contiguous with its header first. */
  private async orderAllSplits(): Promise<boolean> {
    let moved = false;
    for (const column of vscode.window.tabGroups.all.map((eg) => eg.viewColumn)) {
      const eg = this.split(column);
      if (!eg || !this.planFor(eg).length) continue;
      if (!(await this.focusSplit(column))) continue;
      moved = (await this.orderActiveGroup()) || moved;
    }
    return moved;
  }

  /** Reorders the active editor group so each tab group is contiguous with its header first. */
  private async orderActiveGroup(group?: Group): Promise<boolean> {
    const moves = this.planFor(vscode.window.tabGroups.activeTabGroup, group);
    for (const m of moves) {
      if (!(await this.activateIndex(m.from))) break;
      await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'tab', value: m.to + 1 });
      for (let i = 0; i < 20 && !vscode.window.tabGroups.activeTabGroup.tabs[m.to]?.isActive; i++) await delay(25);
    }
    return moves.length > 0;
  }

  private planFor(eg: vscode.TabGroup, group?: Group) {
    const items = this.stripItems(eg);
    const target = computeTargetOrder(items);
    if (group) {
      // Keep original member order even when a later member was opened first.
      const sorted = items.filter((x) => x.group === group.id && !x.isHeader && !x.pinned && x.uri)
        .sort((a,b) => group.members.indexOf(a.uri!) - group.members.indexOf(b.uri!)).map((x) => x.key);
      const keys = new Set(sorted);
      let i = 0;
      for (let n = 0; n < target.length; n++) if (keys.has(target[n])) target[n] = sorted[i++];
      if (config().compact && group.anchor) return planMoves(items.map(x=>x.key), placeGroupAtAnchor(items,target,group.id,group.anchor));
    }
    return planMoves(items.map((x) => x.key), target);
  }

  /** Capture real editors only; a temporary header is not a useful focus destination. */
  private captureShown(): Map<number, TabId> {
    const shown = new Map<number, TabId>();
    for (const eg of vscode.window.tabGroups.all) {
      if (eg.activeTab && !isHeaderTab(eg.activeTab)) shown.set(eg.viewColumn, this.identify(eg.activeTab));
      else {
        const prior = this.lastRealTab.get(eg.viewColumn);
        if (prior && eg.tabs.some((t) => !isHeaderTab(t) && this.sameTab(t, prior))) shown.set(eg.viewColumn, prior);
      }
    }
    return shown;
  }

  /** Restore the file displayed in each pane; never restore a header as a document. */
  private async restoreShown(shown: Map<number, TabId>, home: number): Promise<void> {
    for (const [column, id] of shown) {
      if (column === home) continue;
      const active = this.split(column)?.activeTab;
      if (active && this.sameTab(active, id)) continue;
      if (await this.focusSplit(column)) { await this.activate(id); await this.focusAwayFromHeader(false); }
    }
    if (await this.focusSplit(home)) {
      const homeTab = shown.get(home);
      if (homeTab) await this.activate(homeTab);
    }
    await this.focusAwayFromHeader();
  }

  // ---------- helpers ----------

  /** New webview panels reach the extension's tab model asynchronously. */
  private async headersSettled(): Promise<void> {
    for (let i = 0; i < 20 && !this.headers.allVisibleAsTabs(); i++) await delay(25);
  }

  private stripItems(eg: vscode.TabGroup): StripItem[] {
    return eg.tabs.map((tab, i) => {
      const key = `t${i}`;
      const headerOf = this.headers.groupIdForTab(tab);
      if (headerOf) return { key, group: headerOf, isHeader: true, pinned: tab.isPinned };
      const uri = tabUri(tab)?.toString();
      const group = uri ? this.store.groupOf(uri)?.id : undefined;
      return { key, uri, group, pinned: tab.isPinned };
    });
  }

  private layoutOf(eg: vscode.TabGroup): string {
    return eg.tabs.map((t) => this.headers.groupIdForTab(t) ?? tabUri(t)?.toString() ?? t.label).join('\n');
  }

  private snapshotLayouts(): void {
    this.lastLayout.clear();
    for (const eg of vscode.window.tabGroups.all) this.lastLayout.set(eg.viewColumn, this.layoutOf(eg));
  }

  private identify(tab: vscode.Tab): TabId {
    return { uri: tabUri(tab)?.toString(), headerOf: this.headers.groupIdForTab(tab), label: tab.label };
  }

  private sameTab(t: vscode.Tab, id: TabId): boolean {
    return id.headerOf ? this.headers.groupIdForTab(t) === id.headerOf : id.uri ? tabUri(t)?.toString() === id.uri : t.label === id.label;
  }

  private split(column: number): vscode.TabGroup | undefined {
    return vscode.window.tabGroups.all.find((eg) => eg.viewColumn === column);
  }

  /** Focuses the split in `column` (1–8, VS Code's own limit for these commands). */
  private async focusSplit(column: number): Promise<boolean> {
    if (vscode.window.tabGroups.activeTabGroup.viewColumn === column) return true;
    const command = FOCUS_SPLIT[column - 1];
    if (!command || !this.split(column)) return false;
    await vscode.commands.executeCommand(command);
    for (let i = 0; i < 20 && vscode.window.tabGroups.activeTabGroup.viewColumn !== column; i++) await delay(25);
    return vscode.window.tabGroups.activeTabGroup.viewColumn === column;
  }

  private async activate(id: TabId): Promise<void> {
    const eg = vscode.window.tabGroups.activeTabGroup;
    const index = eg.tabs.findIndex((t) => this.sameTab(t, id));
    if (index >= 0 && !eg.tabs[index].isActive) await this.activateIndex(index);
  }

  /** The workbench index command can return before the tab model reports the active editor. */
  private async activateIndex(index: number): Promise<boolean> {
    const eg = vscode.window.tabGroups.activeTabGroup;
    const target = eg.tabs[index];
    if (!target) return false;
    if (target.isActive) return true;
    const id = this.identify(target);
    await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', index);
    for (let i = 0; i < 20; i++) {
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      if (active && this.sameTab(active, id) && active.group.viewColumn === eg.viewColumn) return true;
      await delay(25);
    }
    // Opening an existing resource is a supported fallback; avoid reopening synthetic tabs.
    if (id.uri && !id.headerOf && this.split(eg.viewColumn)?.tabs.some((t) => this.sameTab(t, id))) {
      await this.reveal(id.uri, eg.viewColumn);
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      return !!active && this.sameTab(active, id);
    }
    return false;
  }

  /** A header is a control. Prefer the previous real file, then a member or nearest real tab. */
  private async focusAwayFromHeader(allowOtherSplit = true): Promise<void> {
    const eg = vscode.window.tabGroups.activeTabGroup;
    const active = eg.activeTab;
    if (active && !isHeaderTab(active)) return;
    const prior = this.lastRealTab.get(eg.viewColumn);
    const groupId = active && this.headers.groupIdForTab(active);
    const g = groupId ? this.store.get(groupId) : undefined;
    const h = active ? eg.tabs.indexOf(active) : -1;
    const real = eg.tabs.map((t, i) => ({t,i})).filter(({t}) => !isHeaderTab(t));
    const previous = prior && real.find(({t}) => this.sameTab(t, prior));
    const member = g && !g.collapsed ? real.find(({t}) => g.members.includes(tabUri(t)?.toString() ?? '')) : undefined;
    const nearest = real.sort((a,b) => Math.abs(a.i-h)-Math.abs(b.i-h) || b.i-a.i)[0];
    const next = previous || member || nearest;
    if (next && await this.activateIndex(next.i)) return;
    // In startup races the tab model may lag the real workbench. Try opening the existing file directly.
    for (const candidate of real) {
      const uri = tabUri(candidate.t);
      if (!uri) continue;
      await this.reveal(uri.toString(), eg.viewColumn);
      for (let i = 0; i < 12; i++) {
        const current = vscode.window.tabGroups.activeTabGroup.activeTab;
        if (current && !isHeaderTab(current)) return;
        await delay(25);
      }
    }
    if (allowOtherSplit) {
      const other = vscode.window.tabGroups.all.find((split) => split.viewColumn !== eg.viewColumn && split.tabs.some((t) => !isHeaderTab(t)));
      if (other && await this.focusSplit(other.viewColumn)) {
        if (isHeaderTabIfPresent(other.activeTab)) await this.focusAwayFromHeader(false);
      }
    }
  }

  private async reveal(uri: string, viewColumn: number): Promise<void> {
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.parse(uri), { viewColumn, preview: false });
  }

  private async openAll(uris: string[], viewColumn: number | undefined, preserveFocus: boolean): Promise<void> {
    const failed: string[] = [];
    for (const uri of uris) {
      try {
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.parse(uri), {
          viewColumn: viewColumn ?? vscode.ViewColumn.Active,
          preview: false,
          preserveFocus,
        });
      } catch {
        failed.push(uri);
      }
    }
    const opened = uris.filter((u) => !failed.includes(u));
    for (let i = 0; i < 40 && opened.some((u) => !openUris().has(u)); i++) await delay(25);
    if (failed.length) {
      void vscode.window.showWarningMessage(`${failed.length} file(s) could not be opened. Their group membership was kept.`);
    }
  }

  private async existing(uris: string[]): Promise<string[]> {
    const checks = await Promise.all(
      uris.map((u) =>
        Promise.resolve(vscode.workspace.fs.stat(vscode.Uri.parse(u))).then(
          () => true,
          () => false,
        ),
      ),
    );
    return uris.filter((_, i) => checks[i]);
  }

  private hiddenUris(): Set<string> {
    return new Set(this.store.all().flatMap(hiddenMembers));
  }

  private columnOf(uris: string[]): number | undefined {
    const set = new Set(uris);
    return allTabs().find((t) => set.has(tabUri(t)?.toString() ?? ''))?.group.viewColumn;
  }

  private rememberActive(): void {
    if (this.busy || this.restoring) return;
    const eg = vscode.window.tabGroups.activeTabGroup;
    const tab = eg.activeTab;
    if (tab && !isHeaderTab(tab)) {
      this.lastRealTab.set(eg.viewColumn, this.identify(tab));
      this.lastHeaderActivation = undefined;
    }
    const uri = tab && tabUri(tab)?.toString();
    if (!uri) return;
    this.store.rememberFocus(uri, eg.viewColumn);
    const g = this.store.groupOf(uri);
    this.previousGroupId = g?.id;
    if (g) this.store.rememberActive(g.id, uri);
  }

  private async restorePins(g: Group): Promise<void> {
    for (const uri of g.pinnedMembers ?? []) {
      const t = this.memberTabs(g).find((x) => tabUri(x)?.toString() === uri);
      if (t && !t.isPinned) {
        await this.reveal(uri, g.viewColumn);
        await vscode.commands.executeCommand('workbench.action.pinEditor');
      }
    }
  }

  /** Restore exactly the requested visible members. Never close dirty files on recovery. */
  private async restoreGroupVisibility(g: Group): Promise<void> {
    this.ensureHome(g);
    const wanted = new Set(visibleMembers(g));
    const hide = this.memberTabs(g).filter((t) => !wanted.has(tabUri(t)!.toString()) && !t.isDirty);
    if (hide.length) await vscode.window.tabGroups.close(hide, true);
    const existing = await this.existing([...wanted].filter((u) => !this.openMemberUris(g).includes(u)));
    await this.openAll(existing, g.viewColumn, true);
    if (g.collapsed) this.store.setVisibleMembers(g.id, this.openMemberUris(g));
    if (config().compact && g.anchor && existing.length && config().reorder && await this.focusSplit(g.viewColumn)) await this.orderActiveGroup(g);
    await this.restorePins(g);
  }

  /** Restore persisted visibility, then explicitly choose a real editor, not the header. */
  private async restoreSession(): Promise<void> {
    const previous = this.store.sessionFocus();
    await this.withBusy(async () => {
      await delay(500);
      const home = vscode.window.tabGroups.activeTabGroup.viewColumn;
      const shown = this.captureShown();
      // Prefer the last actual editor when VS Code restored a synthetic header as active.
      if (previous) this.lastRealTab.set(previous.viewColumn, {uri:previous.uri,label:''});
      // Adopt lazily restored header panels before opening or closing member editors.
      await this.headers.reconcileRestored((column) => this.focusSplit(column));
      for (const g of [...this.store.all()]) await this.restoreGroupVisibility(g);
      if (this.headers.sync()) await this.headersSettled();
      if (config().reorder) await this.orderAllSplits();
      const priorPane = previous && this.split(previous.viewColumn);
      const priorOpen = previous && priorPane?.tabs.some((t) => tabUri(t)?.toString() === previous.uri);
      if (previous && priorOpen) {
        shown.set(previous.viewColumn, {uri:previous.uri,label:''});
        await this.restoreShown(shown, previous.viewColumn);
      } else {
        await this.restoreShown(shown, home);
      }
      // Webview deserialization and tab activation can arrive after the first layout pass.
      await delay(200);
      await this.focusAwayFromHeader();
    });
  }

  private async withBusy<T>(fn: () => Thenable<T> | Promise<T> | T): Promise<T> {
    this.busy++;
    try {
      return await fn();
    } finally {
      // Let VS Code deliver the tab events our own changes caused before listening again.
      await delay(80);
      this.busy--;
      if (!this.busy) { this.snapshotLayouts(); this.rememberActive(); }
    }
  }
}

function isHeaderTabIfPresent(tab: vscode.Tab | undefined): boolean { return !!tab && isHeaderTab(tab); }
