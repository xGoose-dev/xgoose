import { withDeadline } from "@/shared/deadline";
import { sendToTab, type MessageMap } from "@/shared/messages";
import { matchesTaskPage } from "@/shared/scheduledTasks";

const KEPT_TABS_KEY = "xgoose.scheduledKeptTabs";
const TASK_GROUP_NAME = "X Goose";

type KeptTab = { tabId: number; pageUrl?: string; stagingUrl?: string; restoreAutoDiscardable?: boolean };
type KeptTabs = Record<string, KeptTab>;
type ReadyTab = { tabId: number; url: string };
export type ScheduledTabLocation = { windowId: number; groupId?: number };

export async function scheduledTabLocation(preferredWindowId: number): Promise<ScheduledTabLocation> {
  const [groups, windows] = await Promise.all([
    chrome.tabGroups.query({ title: TASK_GROUP_NAME }),
    chrome.windows.getAll({ windowTypes: ["normal"] }),
  ]);
  const regularWindows = new Set(windows.filter(window => !window.incognito).map(window => window.id));
  const matches = groups.filter(group => group.title === TASK_GROUP_NAME && regularWindows.has(group.windowId));
  const existing = matches.find(group => group.windowId === preferredWindowId) ?? matches[0];
  return existing ? { windowId: existing.windowId, groupId: existing.id } : { windowId: preferredWindowId };
}

export async function groupScheduledTab(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId);
  const { windowId, groupId } = await scheduledTabLocation(tab.windowId);
  if (groupId !== undefined) {
    if (tab.groupId === groupId) return;
    if (tab.windowId !== windowId) await chrome.tabs.move(tabId, { windowId, index: -1 });
    await chrome.tabs.group({ tabIds: tabId, groupId });
    return;
  }
  const created = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } });
  await chrome.tabGroups.update(created, { title: TASK_GROUP_NAME, color: "blue" });
  const pinned = await chrome.tabs.query({ windowId, pinned: true });
  await chrome.tabGroups.move(created, { index: pinned.length }).catch(() => {});
}

export async function scheduledTabMessage<K extends "cs:scheduled_ping" | "cs:scheduled_start" | "cs:scheduled_cancel">(
  tabId: number, kind: K, payload: MessageMap[K]["request"],
): Promise<MessageMap[K]["response"] | undefined> {
  return withDeadline(sendToTab(tabId, kind, payload), 1500, "The task tab did not respond.").catch(() => undefined);
}

async function keptTabs(): Promise<KeptTabs> {
  return (await chrome.storage.session.get<{ [KEPT_TABS_KEY]?: KeptTabs }>(KEPT_TABS_KEY))[KEPT_TABS_KEY] ?? {};
}

const saveKeptTabs = (tabs: KeptTabs) => chrome.storage.session.set({ [KEPT_TABS_KEY]: tabs });

function eligible(tab: chrome.tabs.Tab): tab is chrome.tabs.Tab & { id: number; url: string } {
  return tab.id !== undefined && !!tab.url && !tab.incognito && !tab.discarded && !tab.pendingUrl;
}

export async function findTaskChat(url: string, conversationId?: string, resolvedUrl?: string,
  groupId?: number, creatorTabId?: number): Promise<ReadyTab | undefined> {
  const kept = (await keptTabs())[url];
  const tabs = (await chrome.tabs.query({ windowType: "normal" })).filter(eligible).filter(tab =>
    !tab.pinned && (tab.id === creatorTabId || tab.groupId === groupId || tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) &&
    (matchesTaskPage(url, tab.url) || (resolvedUrl && matchesTaskPage(resolvedUrl, tab.url)) ||
    (tab.id === kept?.tabId && matchesTaskPage(kept.pageUrl ?? url, tab.url))),
  );
  tabs.sort((a, b) => Number(b.id === kept?.tabId) - Number(a.id === kept?.tabId) ||
    Number(b.active) - Number(a.active) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  const candidates = await Promise.all(tabs.map(async tab => {
    let chat = await scheduledTabMessage(tab.id, "cs:scheduled_ping", { url: tab.url });
    // A replacement tab can already match the URL while its chat is mounting.
    const until = Date.now() + 1800;
    while (!chat && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 150));
      chat = await scheduledTabMessage(tab.id, "cs:scheduled_ping", { url: tab.url });
    }
    return { tab, chat };
  }));
  const compatible = candidates.filter(candidate => candidate.chat &&
    (!conversationId || candidate.chat.conversationId === conversationId || candidate.chat.conversationId === null));
  const inGroup = groupId === undefined ? [] : compatible.filter(candidate => candidate.tab.groupId === groupId);
  const ready = compatible.find(candidate => candidate.tab.id === creatorTabId)
    ?? inGroup.find(candidate => candidate.chat?.conversationId === conversationId && conversationId)
    ?? inGroup[0]
    ?? compatible.find(candidate => candidate.chat?.conversationId === conversationId && conversationId)
    ?? compatible.find(candidate => candidate.tab.id === kept?.tabId)
    ?? compatible.find(candidate => candidate.chat?.conversationId)
    ?? compatible[0];
  return ready && { tabId: ready.tab.id, url: ready.tab.url };
}

export async function reconcileKeptTaskTabs(urls: Set<string>) {
  const entries = await keptTabs();
  let changed = false;
  const detached = new Map<number, chrome.tabs.Tab>();
  for (const [url, entry] of Object.entries(entries)) {
    const tab = await chrome.tabs.get(entry.tabId).catch(() => undefined);
    const samePage = tab && (entry.pageUrl
      ? matchesTaskPage(entry.pageUrl, tab.url)
      : !tab.url || tab.url === "about:blank" || tab.url === entry.stagingUrl || new URL(tab.url).origin === new URL(url).origin);
    if (!urls.has(url) || !samePage) {
      if (tab && entry.restoreAutoDiscardable) detached.set(entry.tabId, tab);
      delete entries[url];
      changed = true;
    } else if (!entry.pageUrl && tab?.status === "complete" && eligible(tab) && /^https?:/.test(tab.url)) {
      const chat = await scheduledTabMessage(entry.tabId, "cs:scheduled_ping", { url: tab.url });
      if (chat) {
        entry.pageUrl = tab.url;
        delete entry.stagingUrl;
        changed = true;
      }
    }
  }
  for (const [tabId, tab] of detached) {
    const kept = Object.values(entries).find(entry => entry.tabId === tabId);
    if (kept) kept.restoreAutoDiscardable = true;
    else if (tab.autoDiscardable === false) await chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
  }
  if (changed) await saveKeptTabs(entries);
}

export async function prepareTaskTab(url: string, location: ScheduledTabLocation, conversationId?: string,
  stagingUrl?: string, resolvedUrl?: string, creatorTabId?: number): Promise<{ tabId: number; opened: boolean }> {
  const entries = await keptTabs();
  const ready = await findTaskChat(url, conversationId, resolvedUrl, location.groupId, creatorTabId);
  if (entries[url]) {
    const tabId = entries[url].tabId;
    const retained = await chrome.tabs.get(tabId).catch(() => undefined);
    if (retained) {
      const current = retained.url && conversationId
        ? await scheduledTabMessage(tabId, "cs:scheduled_ping", { url: retained.url }) : undefined;
      if (!retained.pinned && (!ready || ready.tabId === tabId) &&
          (!current?.conversationId || current.conversationId === conversationId)) {
        if (!stagingUrl) await groupScheduledTab(tabId);
        if (retained.discarded) await chrome.tabs.reload(tabId);
        return { tabId, opened: false };
      }
      if (entries[url].restoreAutoDiscardable) await chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
      delete entries[url];
    }
  }

  const existing = ready
    ? await chrome.tabs.get(ready.tabId).catch(() => undefined)
    : conversationId ? undefined : (await chrome.tabs.query({ windowType: "normal" })).find(tab =>
      !tab.incognito && !tab.pinned && tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE && matchesTaskPage(url, tab.url));
  const tab = existing ?? await chrome.tabs.create({ url: stagingUrl ?? url, windowId: location.windowId, active: false });
  if (tab.id === undefined) throw new Error("The browser did not return a task tab.");
  if (!stagingUrl) await groupScheduledTab(tab.id);
  const entry: KeptTab = { tabId: tab.id, pageUrl: ready?.url, stagingUrl: existing ? undefined : stagingUrl };
  if (tab.autoDiscardable === true) {
    const protectedTab = await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => undefined);
    entry.restoreAutoDiscardable = protectedTab?.autoDiscardable === false;
  }
  entries[url] = entry;
  await saveKeptTabs(entries);
  if (tab.discarded) await chrome.tabs.reload(tab.id);
  return { tabId: tab.id, opened: !existing };
}

export async function isKeptTaskTab(tabId: number): Promise<boolean> {
  return Object.values(await keptTabs()).some(tab => tab.tabId === tabId);
}
