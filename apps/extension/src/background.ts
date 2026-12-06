import { extension } from './browser';
import {
  createTabSnapshot, errorMessage, getActionBadge, isRecord, isSettingsUpdate,
  type ExtensionMessage, type FrameStatus, type TabGuardSnapshot,
} from './messages';
import {
  SETTINGS_KEYS, applySettingsUpdate, hostFromUrl, isSupportedUrl, normalizeSettings,
  type Settings, type SettingsUpdate,
} from './settings';

interface FrameRegistration extends FrameStatus {
  documentId?: string;
}

type TabFrames = Record<string, FrameRegistration>;
const frameKey = (tabId: number) => `frames:${tabId}`;
const tabChanges = new Map<number, Promise<void>>();
let settingsChange: Promise<unknown> = Promise.resolve();

const readSettings = async () => normalizeSettings(await extension.storage.sync.get<Partial<Record<keyof Settings, unknown>>>(SETTINGS_KEYS));

async function initializeSettings(): Promise<void> {
  const existing = await extension.storage.sync.get<Partial<Record<keyof Settings, unknown>>>(SETTINGS_KEYS);
  const normalized = normalizeSettings(existing);
  const missing = Object.fromEntries(SETTINGS_KEYS.filter((key) => !(key in existing)).map((key) => [key, normalized[key]]));
  if (Object.keys(missing).length) await extension.storage.sync.set(missing);
}

async function updateSettings(update: SettingsUpdate): Promise<Settings> {
  const previous = await readSettings();
  const next = applySettingsUpdate(previous, update);
  const changes = Object.fromEntries(SETTINGS_KEYS
    .filter((key) => JSON.stringify(previous[key]) !== JSON.stringify(next[key]))
    .map((key) => [key, next[key]]));
  if (Object.keys(changes).length) await extension.storage.sync.set(changes);
  return next;
}

function enqueueSettings<T>(change: () => Promise<T>): Promise<T> {
  const task = settingsChange.then(change);
  settingsChange = task.catch(() => {});
  return task;
}

async function readFrames(tabId: number): Promise<TabFrames> {
  const key = frameKey(tabId);
  return (await extension.storage.session.get(key))[key] as TabFrames | undefined ?? {};
}

function orderedFrames(frames: TabFrames): [string, FrameRegistration][] {
  return Object.entries(frames).sort(([, a], [, b]) => Number(b.playing) - Number(a.playing) || b.area - a.area);
}

async function paintBadge(tabId: number, frames: TabFrames): Promise<void> {
  const { text, color } = getActionBadge(orderedFrames(frames)[0]?.[1] ?? null);
  await Promise.all([
    extension.action.setBadgeBackgroundColor({ tabId, color }),
    extension.action.setBadgeText({ tabId, text }),
  ]);
}

async function registerFrame(tabId: number, sender: chrome.runtime.MessageSender, state: FrameStatus | null): Promise<void> {
  const frames = await readFrames(tabId);
  const id = String(sender.frameId ?? 0);
  const previous = frames[id];
  if (state) frames[id] = { ...state, documentId: sender.documentId };
  else if (previous && (!sender.documentId || previous.documentId === sender.documentId)) delete frames[id];
  else return;
  const key = frameKey(tabId);
  if (Object.keys(frames).length) await extension.storage.session.set({ [key]: frames });
  else await extension.storage.session.remove(key);
  await paintBadge(tabId, frames);
}

function changeTab(tabId: number, change: () => Promise<void>): Promise<void> {
  const operation = (tabChanges.get(tabId) ?? Promise.resolve()).then(change);
  const settled = operation.catch(() => {});
  tabChanges.set(tabId, settled);
  void settled.then(() => { if (tabChanges.get(tabId) === settled) tabChanges.delete(tabId); });
  return operation;
}

async function getStatus(tabId: number, url: string | undefined): Promise<TabGuardSnapshot> {
  await tabChanges.get(tabId);
  const frames = await readFrames(tabId);
  // Query only one frame at a time so a preview cannot win the response race.
  const ids = new Set([...orderedFrames(frames).map(([id]) => Number(id)), 0]);
  for (const frameId of ids) {
    const snapshot: TabGuardSnapshot | undefined = await extension.tabs.sendMessage(
      tabId, { type: 'GET_STATUS' } satisfies ExtensionMessage, { frameId },
    ).catch(() => undefined);
    if (snapshot && (frameId === 0 || snapshot.status !== 'no-video')) return snapshot;
    const registration = frames[String(frameId)];
    if (registration && !snapshot) {
      void changeTab(tabId, async () => {
        const current = (await readFrames(tabId))[String(frameId)];
        if (JSON.stringify(current) === JSON.stringify(registration)) {
          await registerFrame(tabId, { frameId, documentId: registration.documentId }, null);
        }
      }).catch(() => {});
    }
  }
  const settings = await readSettings();
  return createTabSnapshot(settings, isSupportedUrl(url) ? hostFromUrl(url) : null, 'unavailable');
}

extension.runtime.onInstalled.addListener(() => { void enqueueSettings(initializeSettings).catch(() => {}); });

extension.tabs.onRemoved.addListener((tabId) => {
  void changeTab(tabId, () => extension.storage.session.remove(frameKey(tabId))).catch(() => {});
});

extension.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status !== 'loading') return;
  void changeTab(tabId, async () => {
    await extension.storage.session.remove(frameKey(tabId));
    await paintBadge(tabId, {});
  }).catch(() => {});
});

extension.runtime.onMessage.addListener((message: unknown, sender, reply): true | undefined => {
  if (!isRecord(message)) return;
  let task: Promise<unknown>;
  if (message.type === 'UPDATE_SETTINGS' && isSettingsUpdate(message.update)) {
    const update = message.update;
    task = enqueueSettings(() => updateSettings(update));
  } else if (message.type === 'GET_TAB_STATUS' && !sender.tab && typeof message.tabId === 'number') {
    task = getStatus(message.tabId, typeof message.url === 'string' ? message.url : undefined);
  } else if (message.type === 'TAB_STATUS' && sender.tab?.id !== undefined &&
    (message.state === null || (isRecord(message.state) && typeof message.state.area === 'number' && typeof message.state.status === 'string'))) {
    const tabId = sender.tab.id;
    const state = message.state as FrameStatus | null;
    task = changeTab(tabId, () => registerFrame(tabId, sender, state)).then(() => ({ ok: true }));
  } else {
    return;
  }
  void task.then(reply, (error) => reply(errorMessage(error)));
  return true;
});
