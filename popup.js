const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const modelSelect = document.getElementById('modelSelect');
const sourceLangSelect = document.getElementById('sourceLang');
const targetLangSelect = document.getElementById('targetLang');
const localTranslateToggle = document.getElementById('localTranslate');
const note = document.getElementById('note');

// Load saved settings
chrome.storage.local.get(['modelSize', 'sourceLang', 'targetLang', 'localTranslate'], (res) => {
    // 'medium' was replaced by turbo
    if (res.modelSize) modelSelect.value = res.modelSize === 'medium' ? 'turbo' : res.modelSize;
    else modelSelect.value = 'turbo'; // Default

    if (res.sourceLang) sourceLangSelect.value = res.sourceLang;
    else sourceLangSelect.value = 'et';

    if (res.targetLang) targetLangSelect.value = res.targetLang;
    else targetLangSelect.value = 'en';

    localTranslateToggle.checked = !!res.localTranslate;
});

// Save settings on change
function saveSettings() {
    chrome.storage.local.set({
        modelSize: modelSelect.value,
        sourceLang: sourceLangSelect.value,
        targetLang: targetLangSelect.value,
        localTranslate: localTranslateToggle.checked
    });
}

modelSelect.addEventListener('change', saveSettings);
sourceLangSelect.addEventListener('change', saveSettings);
targetLangSelect.addEventListener('change', saveSettings);
localTranslateToggle.addEventListener('change', saveSettings);

function updateUI(isTranslating) {
    if (isTranslating) {
        startBtn.disabled = true;
        startBtn.style.opacity = '0.5';
        stopBtn.disabled = false;
        stopBtn.style.opacity = '1';
    } else {
        startBtn.disabled = false;
        startBtn.style.opacity = '1';
        stopBtn.disabled = true;
        stopBtn.style.opacity = '0.5';
    }
}

// Sync buttons with current state
chrome.runtime.sendMessage({ action: 'GET_STATUS' }, (response) => {
    if (chrome.runtime.lastError || !response) {
        updateUI(false);
        return;
    }
    updateUI(response.isTranslating);
    // Opening the popup grants access to this tab, so subtitles move here
    if (response.isTranslating) {
        chrome.runtime.sendMessage({ action: 'ATTACH' }, (res) => {
            if (res && !res.ok) note.textContent = res.error;
        });
    }
});

startBtn.addEventListener('click', () => {
    startBtn.disabled = true;
    note.textContent = '';
    chrome.runtime.sendMessage({ action: 'START' }, (response) => {
        if (response && response.ok) {
            updateUI(true);
        } else {
            updateUI(false);
            if (response && response.error) note.textContent = response.error;
        }
    });
});

stopBtn.addEventListener('click', () => {
    stopBtn.disabled = true;
    note.textContent = '';
    chrome.runtime.sendMessage({ action: 'STOP' }, () => {
        updateUI(false);
    });
});
