const SETTINGS_KEYS = ['modelSize', 'sourceLang', 'targetLang', 'localTranslate'];

// Runtime state in session storage survives service worker restarts
const DEFAULT_STATE = { isTranslating: false, capturedTabId: null, windowId: null, uiTabs: [], badgeTabs: [] };

const BADGES = {
    on: { text: 'ON', color: '#4CAF50', title: 'Translating this tab' },
    pending: { text: '▶', color: '#ff9800', title: 'Click to translate this tab' }
};

async function getState() {
    return { ...DEFAULT_STATE, ...(await chrome.storage.session.get(Object.keys(DEFAULT_STATE))) };
}

// Run state changes one at a time, tab events can arrive in bursts
let taskQueue = Promise.resolve();
function serialized(task) {
    const run = taskQueue.then(task);
    taskQueue = run.catch(() => { });
    return run;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.target === 'offscreen') return;

    if (message.action === 'START' || message.action === 'ATTACH' || message.action === 'STOP') {
        const task = { START: startTranslation, ATTACH: attachActiveTab, STOP: stopTranslation }[message.action];
        serialized(task)
            .then(() => sendResponse({ ok: true }))
            .catch(err => sendResponse({ ok: false, error: err.message }));
        return true;
    }

    if (message.action === 'GET_STATUS') {
        getStatus().then(sendResponse);
        return true;
    }

    // Relay subtitles and status from offscreen to the tab
    if (message.action === 'TO_TAB') {
        chrome.tabs.sendMessage(message.tabId, message.message).catch(() => { });
    }

    if (message.action === 'CAPTURE_LOST') {
        serialized(async () => {
            const state = await getState();
            if (state.capturedTabId !== message.tabId) return;
            await chrome.storage.session.set({ capturedTabId: null });
            await setBadge(message.tabId, 'pending');
        });
    }
});

async function getStatus() {
    const state = await getState();
    // Offscreen page is gone after a crash or extension reload
    if (state.isTranslating && !(await chrome.offscreen.hasDocument())) {
        await chrome.storage.session.set(DEFAULT_STATE);
        return { isTranslating: false };
    }
    return { isTranslating: state.isTranslating };
}

async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab;
}

// The offscreen page may still be loading right after it is created
async function sendToOffscreen(message, attempts = 50) {
    for (let i = 0; i < attempts; i++) {
        try {
            const response = await chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
            if (response?.ok) return;
        } catch (e) { }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Offscreen document is not responding');
}

async function ensureOffscreen() {
    if (await chrome.offscreen.hasDocument()) return;
    await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['USER_MEDIA'],
        justification: 'Tab audio capture and local Whisper execution'
    });
}

async function injectUI(tabId) {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    const { uiTabs } = await getState();
    if (!uiTabs.includes(tabId)) await chrome.storage.session.set({ uiTabs: [...uiTabs, tabId] });
}

async function setBadge(tabId, kind) {
    const badge = BADGES[kind];
    try {
        await chrome.action.setBadgeText({ tabId, text: badge ? badge.text : '' });
        await chrome.action.setTitle({ tabId, title: badge ? badge.title : chrome.runtime.getManifest().name });
        if (badge) await chrome.action.setBadgeBackgroundColor({ tabId, color: badge.color });
    } catch (e) {
        return; // tab is closed
    }
    const { badgeTabs } = await getState();
    if (!badgeTabs.includes(tabId)) await chrome.storage.session.set({ badgeTabs: [...badgeTabs, tabId] });
}

async function startTranslation() {
    const state = await getState();
    if (state.isTranslating && await chrome.offscreen.hasDocument()) return attachActiveTab();

    const tab = await getActiveTab();
    if (!tab) throw new Error('No active tab');
    await ensureOffscreen();

    try {
        await injectUI(tab.id);
    } catch (err) {
        await stopTranslation();
        throw new Error('Open a standard tab (e.g., YouTube) for translation!');
    }

    try {
        const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
        const settings = await chrome.storage.local.get(SETTINGS_KEYS);
        await sendToOffscreen({ action: 'INIT', streamId, tabId: tab.id, settings });
    } catch (err) {
        await stopTranslation();
        throw new Error(`Can't capture this tab: ${err.message}`);
    }

    await chrome.storage.session.set({ isTranslating: true, capturedTabId: tab.id, windowId: tab.windowId });
    await setBadge(tab.id, 'on');
    await sendToOffscreen({ action: 'SYNC_UI', tabId: tab.id });
}

// Popup was opened: Chrome granted access to this tab, so subtitles can move here
async function attachActiveTab() {
    const tab = await getActiveTab();
    if (tab) await attachTab(tab, true);
}

// Move capture and subtitles to the tab
async function attachTab(tab, fromUser) {
    const state = await getState();
    if (!state.isTranslating) return;

    if (tab.id === state.capturedTabId) {
        // Already captured: only restore the sidebar (e.g. after navigation)
        await injectUI(tab.id);
        await setBadge(tab.id, 'on');
        await sendToOffscreen({ action: 'SYNC_UI', tabId: tab.id });
        return;
    }

    let streamId;
    try {
        // Chrome allows capture only of tabs where the extension icon was clicked
        streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
        await injectUI(tab.id);
    } catch (err) {
        // After a click access is granted, so only browser pages fail here
        if (fromUser) throw new Error("This page can't be translated");
        await setBadge(tab.id, 'pending');
        return;
    }

    const oldTabId = state.capturedTabId;
    await sendToOffscreen({ action: 'SWITCH_CAPTURE', streamId, tabId: tab.id });
    await chrome.storage.session.set({ capturedTabId: tab.id, windowId: tab.windowId });
    await setBadge(tab.id, 'on');
    await sendToOffscreen({ action: 'SYNC_UI', tabId: tab.id });

    if (oldTabId !== null) {
        await setBadge(oldTabId, null);
        chrome.tabs.sendMessage(oldTabId, { action: 'STATUS', status: { phase: 'paused' } }).catch(() => { });
    }
}

async function stopTranslation() {
    const state = await getState();
    if (await chrome.offscreen.hasDocument()) {
        await sendToOffscreen({ action: 'STOP_CAPTURE' }, 3).catch(() => { });
        await chrome.offscreen.closeDocument();
    }
    for (const tabId of state.uiTabs) {
        chrome.tabs.sendMessage(tabId, { action: 'HIDE_UI' }).catch(() => { });
    }
    for (const tabId of state.badgeTabs) {
        chrome.action.setBadgeText({ tabId, text: '' }).catch(() => { });
        chrome.action.setTitle({ tabId, title: chrome.runtime.getManifest().name }).catch(() => { });
    }
    await chrome.storage.session.set(DEFAULT_STATE);
}

// Follow the active tab in the window being translated
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    serialized(async () => {
        const state = await getState();
        if (!state.isTranslating || windowId !== state.windowId || tabId === state.capturedTabId) return;
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        // Skip tabs the user has already left
        if (tab?.active) await attachTab(tab, false);
    });
});

// Navigation removes the sidebar, put it back
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status !== 'complete') return;
    serialized(async () => {
        const state = await getState();
        if (!state.isTranslating || tabId !== state.capturedTabId) return;
        try {
            await injectUI(tabId);
            await setBadge(tabId, 'on');
            await sendToOffscreen({ action: 'SYNC_UI', tabId });
        } catch (e) {
            // A new site revokes access until the icon is clicked again
            await setBadge(tabId, 'pending');
        }
    });
});

chrome.tabs.onRemoved.addListener((tabId) => {
    serialized(async () => {
        const state = await getState();
        if (!state.isTranslating) return;
        await chrome.storage.session.set({
            uiTabs: state.uiTabs.filter(id => id !== tabId),
            badgeTabs: state.badgeTabs.filter(id => id !== tabId)
        });
        if (tabId !== state.capturedTabId) return;

        await chrome.storage.session.set({ capturedTabId: null });
        await sendToOffscreen({ action: 'STOP_CAPTURE' });
        // Continue in the tab that became active, if Chrome allows it
        const [tab] = await chrome.tabs.query({ active: true, windowId: state.windowId }).catch(() => []);
        if (tab) await attachTab(tab, false);
    });
});

// Captured tab dragged to another window
chrome.tabs.onAttached.addListener((tabId, { newWindowId }) => {
    serialized(async () => {
        const state = await getState();
        if (state.isTranslating && tabId === state.capturedTabId) await chrome.storage.session.set({ windowId: newWindowId });
    });
});

// Forward settings changes to the offscreen document
chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const settings = {};
    for (const key of SETTINGS_KEYS) {
        if (changes[key]) settings[key] = changes[key].newValue;
    }
    if (Object.keys(settings).length === 0) return;
    chrome.offscreen.hasDocument().then(exists => {
        if (exists) sendToOffscreen({ action: 'UPDATE_SETTINGS', settings }).catch(() => { });
    });
});

// State from older versions was kept in local storage
chrome.runtime.onInstalled.addListener(() => {
    chrome.storage.local.remove(['isTranslating', 'activeTabId']);
});
