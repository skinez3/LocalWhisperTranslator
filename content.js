(() => {
    const MB = 1048576;

    // Build draggable sidebar
    function createSidebar() {
        const container = document.createElement('div');
        container.id = 'ai-translator-sidebar';
        container.style.cssText = `
            position: fixed;
            top: 20px;
            right: 20px;
            width: 300px;
            height: 400px;
            background: rgba(0, 0, 0, 0.85);
            color: white;
            border: 1px solid #444;
            border-radius: 8px;
            z-index: 2147483647;
            display: flex;
            flex-direction: column;
            box-shadow: 0 4px 12px rgba(0,0,0,0.5);
            resize: both;
            overflow: hidden;
            font-family: Arial, sans-serif;
        `;

        const header = document.createElement('div');
        header.style.cssText = `
            background: #333;
            padding: 10px;
            cursor: move;
            font-weight: bold;
            user-select: none;
            border-bottom: 1px solid #555;
            display: flex;
            justify-content: space-between;
            align-items: center;
        `;

        const title = document.createElement('span');
        title.innerText = 'Translation (History) ✥';

        const closeBtn = document.createElement('span');
        closeBtn.id = 'ai-translator-close';
        closeBtn.innerText = '✖';
        closeBtn.title = 'Stop translation';
        closeBtn.style.cssText = `
            cursor: pointer;
            color: #ff5555;
            font-size: 16px;
            padding: 0 5px;
            line-height: 1;
        `;

        header.appendChild(title);
        header.appendChild(closeBtn);

        // Model state: text, progress bar and download details
        const panel = document.createElement('div');
        panel.id = 'ai-translator-panel';
        panel.style.cssText = 'padding: 8px 10px; border-bottom: 1px solid #444; display: flex; flex-direction: column; gap: 6px;';

        const panelText = document.createElement('div');
        panelText.id = 'ai-translator-panel-text';
        panelText.style.cssText = 'font-size: 13px; font-style: italic;';

        const track = document.createElement('div');
        track.id = 'ai-translator-track';
        track.style.cssText = 'height: 6px; background: #444; border-radius: 3px; overflow: hidden;';

        const fill = document.createElement('div');
        fill.id = 'ai-translator-fill';
        fill.style.cssText = 'height: 100%; width: 0%; background: #ff9800; border-radius: 3px; transition: width 0.3s;';
        track.appendChild(fill);

        const details = document.createElement('div');
        details.id = 'ai-translator-details';
        details.style.cssText = 'font-size: 12px; color: #a0a0a0;';

        panel.appendChild(panelText);
        panel.appendChild(track);
        panel.appendChild(details);

        const historyArea = document.createElement('div');
        historyArea.id = 'ai-translator-history';
        historyArea.style.cssText = `
            flex-grow: 1;
            padding: 10px;
            overflow-y: auto;
            font-size: 16px;
            line-height: 1.4;
        `;

        container.appendChild(header);
        container.appendChild(panel);
        container.appendChild(historyArea);
        document.body.appendChild(container);

        // Drag logic
        let isDragging = false;
        let offsetX, offsetY;

        header.addEventListener('mousedown', (e) => {
            if (e.target === closeBtn) return;
            isDragging = true;
            offsetX = e.clientX - container.getBoundingClientRect().left;
            offsetY = e.clientY - container.getBoundingClientRect().top;
        });

        const onMouseMove = (e) => {
            if (!isDragging) return;
            container.style.left = (e.clientX - offsetX) + 'px';
            container.style.top = (e.clientY - offsetY) + 'px';
            container.style.right = 'auto';
        };
        const onMouseUp = () => {
            isDragging = false;
        };
        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
        window.__aiTranslatorCleanup = () => {
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
        };

        renderStatus({ phase: 'loading', label: 'speech model' });
    }

    function findUI() {
        const container = document.getElementById('ai-translator-sidebar');
        if (!container) return null;
        return {
            container,
            panel: container.querySelector('#ai-translator-panel'),
            text: container.querySelector('#ai-translator-panel-text'),
            track: container.querySelector('#ai-translator-track'),
            fill: container.querySelector('#ai-translator-fill'),
            details: container.querySelector('#ai-translator-details'),
            history: container.querySelector('#ai-translator-history')
        };
    }

    // Create the sidebar or reuse the one left by a previous injection
    function ensureSidebar() {
        const old = document.getElementById('ai-translator-sidebar');
        // Sidebar from an older version has no status panel
        if (old && !old.querySelector('#ai-translator-panel')) old.remove();
        if (!document.getElementById('ai-translator-sidebar')) createSidebar();
        // Rebind: the handler of a previous injection may belong to a reloaded extension
        findUI().container.querySelector('#ai-translator-close').onclick = () => {
            chrome.runtime.sendMessage({ action: 'STOP' });
        };
    }

    function removeSidebar() {
        const ui = findUI();
        if (ui) ui.container.remove();
        if (window.__aiTranslatorCleanup) window.__aiTranslatorCleanup();
        window.__aiTranslatorCleanup = null;
    }

    function formatTime(seconds) {
        const s = Math.max(1, Math.round(seconds));
        if (s < 60) return `${s} s`;
        const m = Math.floor(s / 60);
        if (m < 10) return `${m} min ${s % 60} s`;
        if (m < 60) return `${m} min`;
        return `${Math.floor(m / 60)} h ${m % 60} min`;
    }

    function downloadDetails(p) {
        const size = p.total ? `${Math.round(p.loaded / MB)} / ${Math.round(p.total / MB)} MB` : `${Math.round(p.loaded / MB)} MB`;
        const speed = p.speed > 0 ? `${(p.speed / MB).toFixed(1)} MB/s` : '';
        const eta = p.eta !== null && p.eta !== undefined ? `~${formatTime(p.eta)} left` : '';
        return [size, speed, eta].filter(Boolean).join(' · ');
    }

    // Determinate width, or a sliding block when the amount of work is unknown
    function setBar(fill, percent, busy) {
        if (busy) {
            fill.style.width = '30%';
            if (!fill.__anim) {
                fill.__anim = fill.animate(
                    [{ transform: 'translateX(-100%)' }, { transform: 'translateX(340%)' }],
                    { duration: 1200, iterations: Infinity }
                );
            }
        } else {
            if (fill.__anim) fill.__anim.cancel();
            fill.__anim = null;
            fill.style.width = `${percent ?? 0}%`;
        }
    }

    // Hide the panel once the model is ready and subtitles are coming
    function updatePanelVisibility(ui) {
        const hide = ui.panel.dataset.phase === 'ready' && ui.history.children.length > 0;
        ui.panel.style.display = hide ? 'none' : 'flex';
    }

    function renderStatus(status) {
        const ui = findUI();
        if (!ui) return;
        const p = status.progress;
        const label = status.label || 'model';
        let text = '', color = '#ff9800', details = '', percent = null, busy = false;

        if (status.phase === 'loading') {
            percent = p && p.percent !== null ? p.percent : null;
            busy = percent === null;
            text = `⏳ Loading ${label}${percent !== null ? `: ${percent}%` : '...'}`;
            if (p) details = downloadDetails(p);
        } else if (status.phase === 'preparing') {
            busy = true;
            text = `⏳ Preparing ${label}...`;
        } else if (status.phase === 'ready') {
            color = '#4CAF50';
            text = '✅ Model is ready. Waiting for speech...';
        } else if (status.phase === 'paused') {
            color = '#a0a0a0';
            text = '⏸ Paused: another tab is being translated';
            details = 'Switch back to this tab to continue';
        } else if (status.phase === 'error') {
            color = '#ff5555';
            text = `❌ ${label[0].toUpperCase() + label.slice(1)} error: ${status.error}`;
        }

        ui.panel.dataset.phase = status.phase;
        ui.text.textContent = text;
        ui.text.style.color = color;
        ui.details.textContent = details;
        ui.details.style.display = details ? 'block' : 'none';
        ui.track.style.display = percent !== null || busy ? 'block' : 'none';
        setBar(ui.fill, percent, busy);
        updatePanelVisibility(ui);
    }

    // Add new subtitle row
    function appendOriginal(msgId, originalText, pending) {
        const ui = findUI();
        if (!ui) return;

        const itemElement = document.createElement('div');
        itemElement.style.cssText = 'margin-bottom: 12px; border-bottom: 1px solid #444; padding-bottom: 8px; display: flex; flex-direction: column; gap: 4px;';

        const originalDiv = document.createElement('div');
        originalDiv.style.cssText = 'font-size: 13px; color: #a0a0a0; font-style: italic;';
        originalDiv.innerText = originalText;

        const translatedDiv = document.createElement('div');
        translatedDiv.id = `trans-text-${msgId}`;
        translatedDiv.style.cssText = 'font-size: 15px; color: #ff9800; font-style: italic;';
        translatedDiv.innerText = pending || '⏳ Translating...';

        itemElement.appendChild(originalDiv);
        itemElement.appendChild(translatedDiv);

        ui.history.appendChild(itemElement);
        ui.history.scrollTop = ui.history.scrollHeight;
        updatePanelVisibility(ui);
    }

    // Fill in translated text
    function updateTranslation(msgId, translatedText, isError) {
        const translatedDiv = document.getElementById(`trans-text-${msgId}`);
        if (!translatedDiv) return;
        translatedDiv.style.cssText = isError
            ? 'font-size: 14px; color: #ff5555; font-style: italic;'
            : 'font-size: 16px; color: #ffffff; font-style: normal;';
        translatedDiv.innerText = translatedText;
    }

    // Handle messages from background
    const listener = (message) => {
        if (message.action === 'STATUS') renderStatus(message.status);
        if (message.action === 'SHOW_ORIGINAL') appendOriginal(message.msgId, message.original, message.pending);
        if (message.action === 'UPDATE_TRANSLATION') updateTranslation(message.msgId, message.translated, message.isError);
        if (message.action === 'HIDE_UI') {
            removeSidebar();
            chrome.runtime.onMessage.removeListener(listener);
            window.__aiTranslatorListener = null;
        }
    };

    // Re-injection replaces the previous listener instead of adding a second one
    if (window.__aiTranslatorListener) chrome.runtime.onMessage.removeListener(window.__aiTranslatorListener);
    window.__aiTranslatorListener = listener;
    chrome.runtime.onMessage.addListener(listener);

    ensureSidebar();
})();
