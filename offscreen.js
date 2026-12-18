import { pipeline, env } from './transformers.js';

env.backends.onnx.wasm.numThreads = 1;
// Load ONNX Runtime files from the extension, remote scripts are blocked by CSP
env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('');
// Prefer the discrete GPU on laptops
if (env.backends.onnx.webgpu) env.backends.onnx.webgpu.powerPreference = 'high-performance';
env.allowLocalModels = false;

const SAMPLE_RATE = 16000;
// Whisper always encodes a 30 s window, so shorter input costs the same
const WHISPER_WINDOW = SAMPLE_RATE * 30;

const MODEL_IDS = {
    tiny: 'onnx-community/whisper-tiny',
    base: 'onnx-community/whisper-base',
    small: 'onnx-community/whisper-small',
    turbo: 'onnx-community/whisper-large-v3-turbo',
    // Old setting, turbo is faster and more accurate than medium
    medium: 'onnx-community/whisper-large-v3-turbo'
};

const TRANSLATION_MODEL_ID = 'Xenova/nllb-200-distilled-600M';
const TRANSLATION_FILES = ['onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx'];
// Whisper language codes -> NLLB codes (NLLB has no Breton, Hawaiian and Latin)
const NLLB_CODES = {
    af: 'afr_Latn', sq: 'als_Latn', am: 'amh_Ethi', ar: 'arb_Arab', hy: 'hye_Armn', as: 'asm_Beng',
    az: 'azj_Latn', ba: 'bak_Cyrl', eu: 'eus_Latn', be: 'bel_Cyrl', bn: 'ben_Beng', bs: 'bos_Latn',
    bg: 'bul_Cyrl', my: 'mya_Mymr', ca: 'cat_Latn', zh: 'zho_Hans', hr: 'hrv_Latn', cs: 'ces_Latn',
    da: 'dan_Latn', nl: 'nld_Latn', en: 'eng_Latn', et: 'est_Latn', fo: 'fao_Latn', fi: 'fin_Latn',
    fr: 'fra_Latn', gl: 'glg_Latn', ka: 'kat_Geor', de: 'deu_Latn', el: 'ell_Grek', gu: 'guj_Gujr',
    ht: 'hat_Latn', ha: 'hau_Latn', he: 'heb_Hebr', hi: 'hin_Deva', hu: 'hun_Latn', is: 'isl_Latn',
    id: 'ind_Latn', it: 'ita_Latn', ja: 'jpn_Jpan', jw: 'jav_Latn', kn: 'kan_Knda', kk: 'kaz_Cyrl',
    km: 'khm_Khmr', ko: 'kor_Hang', lo: 'lao_Laoo', lv: 'lvs_Latn', ln: 'lin_Latn', lt: 'lit_Latn',
    lb: 'ltz_Latn', mk: 'mkd_Cyrl', mg: 'plt_Latn', ms: 'zsm_Latn', ml: 'mal_Mlym', mt: 'mlt_Latn',
    mi: 'mri_Latn', mr: 'mar_Deva', mn: 'khk_Cyrl', ne: 'npi_Deva', no: 'nob_Latn', nn: 'nno_Latn',
    oc: 'oci_Latn', ps: 'pbt_Arab', fa: 'pes_Arab', pl: 'pol_Latn', pt: 'por_Latn', pa: 'pan_Guru',
    ro: 'ron_Latn', ru: 'rus_Cyrl', sa: 'san_Deva', sr: 'srp_Cyrl', sn: 'sna_Latn', sd: 'snd_Arab',
    si: 'sin_Sinh', sk: 'slk_Latn', sl: 'slv_Latn', so: 'som_Latn', es: 'spa_Latn', su: 'sun_Latn',
    sw: 'swh_Latn', sv: 'swe_Latn', tl: 'tgl_Latn', tg: 'tgk_Cyrl', ta: 'tam_Taml', tt: 'tat_Cyrl',
    te: 'tel_Telu', th: 'tha_Thai', bo: 'bod_Tibt', tr: 'tur_Latn', tk: 'tuk_Latn', uk: 'ukr_Cyrl',
    ur: 'urd_Arab', uz: 'uzn_Latn', vi: 'vie_Latn', cy: 'cym_Latn', yi: 'ydd_Hebr', yo: 'yor_Latn'
};
// Phrases translated together, batching is much faster on CPU
const LOCAL_BATCH = 4;
const LOCAL_TIMEOUT = 120000;

let transcriber = null;
let isModelLoading = false;
let reloadPending = false;
let currentTranscription = Promise.resolve();

let captureTabId = null;
let captureToken = 0;
let captureFailure = null;
let audioContext = null;
let activeStream = null;
let keepAliveInterval = null;

let transcriptionQueue = [];
let isTranscribing = false;

let translatorWorker = null;
let translatorLanguages = null;
let localQueue = [];
let localInFlight = [];
let localTimer = null;
let requestId = 0;

// Model states shown in the sidebar panel
let speechStatus = { phase: 'loading', progress: null };
let translationStatus = null;

// Current settings
let currentSettings = {
    modelSize: 'turbo',
    sourceLang: 'et',
    targetLang: 'en',
    localTranslate: false
};

function sendToTab(tabId, message) {
    if (tabId === null) return;
    chrome.runtime.sendMessage({ action: 'TO_TAB', tabId, message }).catch(() => { });
}

// Most important state for the panel: speech model first, then translation model
function currentStatus() {
    if (speechStatus.phase !== 'ready') return { ...speechStatus, label: 'speech model' };
    if (translationStatus && translationStatus.phase !== 'ready') return { ...translationStatus, label: 'translation model' };
    return { phase: 'ready' };
}

// A failed capture stays visible in its tab until capture is retried
function statusFor(tabId) {
    if (captureFailure?.tabId === tabId) return { phase: 'error', label: 'tab audio', error: captureFailure.error };
    return currentStatus();
}

function broadcastStatus() {
    sendToTab(captureTabId, { action: 'STATUS', status: currentStatus() });
}

// File sizes from the Hub API: progress works even without Content-Length
async function fetchFileSizes(modelId) {
    try {
        const response = await fetch(`https://huggingface.co/api/models/${modelId}/tree/main/onnx`, { signal: AbortSignal.timeout(5000) });
        if (!response.ok) return {};
        const files = await response.json();
        return Object.fromEntries(files.map(file => [file.path, file.lfs?.size ?? file.size]));
    } catch (e) {
        return {};
    }
}

// Download progress of one model with smoothed speed and time left
class DownloadTracker {
    constructor(sizes, expectedFiles, onUpdate) {
        this.sizes = sizes;
        this.onUpdate = onUpdate;
        this.files = new Map();
        // Known sizes give a stable total before every file has started
        for (const file of expectedFiles) {
            if (sizes[file]) this.files.set(file, { loaded: 0, size: sizes[file] });
        }
        this.startTime = performance.now();
        this.sample = null;
        this.speed = 0;
        this.lastEmit = 0;
        this.lastPercent = null;
    }

    handle(data) {
        if (!/\.onnx/.test(data.file || '')) return;
        const file = this.files.get(data.file) || { loaded: 0, size: 0 };
        if (data.status === 'progress') {
            file.loaded = data.loaded;
            // Without Content-Length the reported total just follows the loaded bytes
            file.size = this.sizes[data.file] || (data.total > data.loaded ? data.total : file.size);
        } else if (data.status === 'done') {
            file.size = file.size || file.loaded;
            file.loaded = file.size;
        } else {
            return;
        }
        this.files.set(data.file, file);
        this.emit(data.status === 'done');
    }

    emit(force) {
        const now = performance.now();
        let loaded = 0, total = 0, known = true;
        for (const file of this.files.values()) {
            loaded += file.loaded;
            total += file.size;
            if (!file.size) known = false;
        }

        if (!this.sample) {
            this.sample = { time: now, bytes: loaded };
        } else if (now - this.sample.time >= 500) {
            const speed = (loaded - this.sample.bytes) / ((now - this.sample.time) / 1000);
            this.speed = this.speed ? this.speed * 0.7 + speed * 0.3 : speed;
            this.sample = { time: now, bytes: loaded };
        }

        const percent = known && total > 0 ? Math.min(100, Math.floor(loaded / total * 100)) : null;
        if (percent === 100 && this.lastPercent === 100) return;
        if (!force && percent !== 100 && now - this.lastEmit < 250) return;
        this.lastEmit = now;
        this.lastPercent = percent;

        // Time left needs a couple of seconds of speed samples
        const eta = percent !== null && this.speed > 0 && now - this.startTime > 2000 ? (total - loaded) / this.speed : null;
        this.onUpdate({ percent, loaded, total: known ? total : null, speed: this.speed, eta });
    }
}

// fp16 weights need the shader-f16 GPU feature
async function isFp16Supported() {
    try {
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        return !!adapter && adapter.features.has('shader-f16');
    } catch (e) {
        return false;
    }
}

// Load Whisper model on WebGPU
async function loadSpeechModel() {
    if (transcriber || isModelLoading) return;
    isModelLoading = true;
    const modelId = MODEL_IDS[currentSettings.modelSize] || MODEL_IDS.turbo;
    speechStatus = { phase: 'loading', progress: null };
    broadcastStatus();

    try {
        const fp16 = await isFp16Supported();
        const sizes = await fetchFileSizes(modelId);
        const files = [`onnx/encoder_model${fp16 ? '_fp16' : ''}.onnx`, 'onnx/decoder_model_merged_q4.onnx'];
        const tracker = new DownloadTracker(sizes, files, (progress) => {
            speechStatus = progress.percent === 100 ? { phase: 'preparing' } : { phase: 'loading', progress };
            broadcastStatus();
        });

        const model = await pipeline('automatic-speech-recognition', modelId, {
            device: 'webgpu',
            progress_callback: (data) => tracker.handle(data),
            dtype: {
                // Encoder is sensitive to quantization, q4 decoder generates tokens fastest
                encoder_model: fp16 ? 'fp16' : 'fp32',
                decoder_model_merged: 'q4'
            }
        });
        speechStatus = { phase: 'preparing' };
        broadcastStatus();

        // Compile GPU shaders now so the first phrase isn't delayed
        await model(new Float32Array(SAMPLE_RATE), {
            language: currentSettings.sourceLang,
            task: 'transcribe',
            max_new_tokens: 4
        }).catch(e => console.warn('Warm-up error:', e));
        // Expose only after warm-up so phrases don't run in parallel with it
        transcriber = model;
        speechStatus = { phase: 'ready' };
    } catch (err) {
        console.error('Whisper load error:', err);
        speechStatus = { phase: 'error', error: err.message || 'WebGPU / model loading error' };
    } finally {
        isModelLoading = false;
    }
    broadcastStatus();

    // Model size changed while this one was loading
    if (reloadPending) {
        reloadPending = false;
        return reloadModel();
    }
    loadTranslationModel();
}

// Swap the Whisper model (size changed in settings)
async function reloadModel() {
    if (isModelLoading) {
        reloadPending = true;
        return;
    }
    const oldModel = transcriber;
    transcriber = null;
    // Let a running transcription finish before freeing GPU memory
    await currentTranscription;
    if (oldModel) {
        try { await oldModel.dispose(); } catch (e) { console.error('Dispose error:', e); }
    }
    await loadSpeechModel();
}

// Local translation runs in a worker, so CPU inference doesn't block audio handling
async function loadTranslationModel() {
    if (!currentSettings.localTranslate || translatorWorker || !transcriber) return;
    const worker = translatorWorker = new Worker('translator-worker.js', { type: 'module' });
    translationStatus = { phase: 'loading', progress: null };
    broadcastStatus();

    const sizes = await fetchFileSizes(TRANSLATION_MODEL_ID);
    // Switched off while the sizes were loading
    if (worker !== translatorWorker) return;
    const tracker = new DownloadTracker(sizes, TRANSLATION_FILES, (progress) => {
        translationStatus = progress.percent === 100 ? { phase: 'preparing' } : { phase: 'loading', progress };
        broadcastStatus();
    });

    worker.onmessage = ({ data }) => {
        if (worker !== translatorWorker) return;
        if (data.type === 'progress') {
            tracker.handle(data.data);
        } else if (data.type === 'ready') {
            translatorLanguages = new Set(data.languages);
            translationStatus = { phase: 'ready' };
            broadcastStatus();
            pumpLocalQueue();
        } else if (data.type === 'error') {
            failTranslationModel(data.message);
        } else {
            onLocalResult(data);
        }
    };
    worker.onerror = (event) => {
        if (worker === translatorWorker) failTranslationModel(event.message || 'Translation worker crashed');
    };
    worker.postMessage({ type: 'load', modelId: TRANSLATION_MODEL_ID });
}

function failTranslationModel(error) {
    console.error('Translation model error:', error);
    translationStatus = { phase: 'error', error };
    broadcastStatus();
    const items = [...localInFlight, ...localQueue];
    clearTimeout(localTimer);
    localInFlight = [];
    localQueue = [];
    items.forEach(item => sendTranslation(item, '⚠ Local translation is unavailable', true));
}

// Back to Google: pending phrases are translated there
function unloadTranslationModel() {
    if (translatorWorker) translatorWorker.terminate();
    translatorWorker = null;
    translatorLanguages = null;
    translationStatus = null;
    clearTimeout(localTimer);
    const items = [...localInFlight, ...localQueue];
    localInFlight = [];
    localQueue = [];
    items.forEach(translateWithGoogle);
    broadcastStatus();
}

// Apply settings from storage, reload models when needed
function applySettings(settings = {}) {
    const previous = { ...currentSettings };
    for (const key of Object.keys(currentSettings)) {
        if (settings[key] !== undefined) currentSettings[key] = settings[key];
    }
    // Also retry after a failed load
    const speechStarted = transcriber || isModelLoading || speechStatus.phase === 'error';
    if (currentSettings.modelSize !== previous.modelSize && speechStarted) reloadModel();
    if (currentSettings.localTranslate !== previous.localTranslate) {
        if (currentSettings.localTranslate) loadTranslationModel();
        else unloadTranslationModel();
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.target !== 'offscreen') return;

    if (message.action === 'INIT') {
        applySettings(message.settings);
        // Stream id expires in a few seconds, so capture before the (possibly long) model load
        startAudioCapture(message.streamId, message.tabId);
        loadSpeechModel();
    } else if (message.action === 'SWITCH_CAPTURE') {
        startAudioCapture(message.streamId, message.tabId);
    } else if (message.action === 'STOP_CAPTURE') {
        stopAudioCapture();
    } else if (message.action === 'SYNC_UI') {
        sendToTab(message.tabId, { action: 'STATUS', status: statusFor(message.tabId) });
    } else if (message.action === 'UPDATE_SETTINGS') {
        applySettings(message.settings);
    }
    sendResponse({ ok: true });
});

// Release audio resources
function stopAudioCapture() {
    captureToken++;
    captureTabId = null;
    if (activeStream) {
        activeStream.getTracks().forEach(track => track.stop());
        activeStream = null;
    }
    if (audioContext) {
        audioContext.close().catch(() => { });
        audioContext = null;
    }
    if (keepAliveInterval) {
        clearInterval(keepAliveInterval);
        keepAliveInterval = null;
    }
}

// Tell background the tab is no longer captured
function reportCaptureLost(tabId, error) {
    stopAudioCapture();
    if (error) {
        captureFailure = { tabId, error };
        sendToTab(tabId, { action: 'STATUS', status: statusFor(tabId) });
    }
    chrome.runtime.sendMessage({ action: 'CAPTURE_LOST', tabId }).catch(() => { });
}

// Capture tab audio at 16 kHz
async function startAudioCapture(streamId, tabId) {
    stopAudioCapture();
    const token = captureToken;
    captureTabId = tabId;
    captureFailure = null;

    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
            video: false
        });
        // Another tab was selected while waiting
        if (token !== captureToken) {
            stream.getTracks().forEach(track => track.stop());
            return;
        }
        activeStream = stream;
        // Tab closed or capture stopped by Chrome
        stream.getAudioTracks()[0]?.addEventListener('ended', () => {
            if (token === captureToken) reportCaptureLost(tabId);
        });

        const context = audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });

        // Keep context from suspending
        keepAliveInterval = setInterval(() => {
            if (context.state === 'suspended') context.resume();
        }, 1000);

        const source = context.createMediaStreamSource(stream);
        // Keep tab audible
        source.connect(context.destination);

        // Boost quiet speech
        const compressor = context.createDynamicsCompressor();
        compressor.threshold.value = -60;
        compressor.knee.value = 30;
        compressor.ratio.value = 12;
        compressor.attack.value = 0.003;
        compressor.release.value = 0.25;

        const gainNode = context.createGain();
        gainNode.gain.value = 2.5;

        source.connect(compressor);
        compressor.connect(gainNode);

        await processAudio(context, gainNode, source, tabId, token);
    } catch (err) {
        console.error('Tab audio access error:', err);
        if (token === captureToken) reportCaptureLost(tabId, err.message || String(err));
    }
}

// Split audio into phrases by silence
async function processAudio(context, audioNode, rawNode, tabId, token) {
    try {
        await context.audioWorklet.addModule('audio-processor.js');
        if (token !== captureToken) return;
        // Input 0: boosted audio for Whisper, input 1: raw audio for silence detection
        const workletNode = new AudioWorkletNode(context, 'whisper-audio-processor', {
            numberOfInputs: 2,
            channelCount: 1,
            channelCountMode: 'explicit'
        });

        const MIN_SAMPLES = SAMPLE_RATE * 1.5;
        const MAX_SAMPLES = SAMPLE_RATE * 10.0;
        const SILENCE_THRESHOLD = SAMPLE_RATE * 0.7;
        const ABSOLUTE_MIN_VOLUME = 0.005;
        // Chunk this much quieter than the phrase peak counts as a pause (music under speech)
        const PAUSE_RATIO = 0.3;

        let audioChunks = [];
        let totalSamples = 0;
        let silenceSamples = 0;
        let isSpeaking = false;
        let phrasePeak = 0;
        let preRoll = null;

        workletNode.port.onmessage = (event) => {
            // rms is measured before the compressor, which lifts noise above any threshold
            const { audio: chunk, rms } = event.data;

            if (rms >= ABSOLUTE_MIN_VOLUME && rms >= phrasePeak * PAUSE_RATIO) {
                // Keep the chunk before speech so the first syllable isn't cut
                if (!isSpeaking && preRoll) {
                    audioChunks.push(preRoll);
                    totalSamples += preRoll.length;
                }
                isSpeaking = true;
                silenceSamples = 0;
            } else {
                silenceSamples += chunk.length;
            }

            if (isSpeaking) {
                audioChunks.push(chunk);
                totalSamples += chunk.length;
                phrasePeak = Math.max(phrasePeak, rms);
                preRoll = null;

                const isPhraseFinished = silenceSamples >= SILENCE_THRESHOLD && totalSamples >= MIN_SAMPLES;
                const isBufferFull = totalSamples >= MAX_SAMPLES;

                if (isPhraseFinished || isBufferFull) {
                    const combined = combineFloat32Arrays(audioChunks);
                    audioChunks = [];
                    totalSamples = 0;
                    silenceSamples = 0;
                    isSpeaking = false;
                    phrasePeak = 0;
                    enqueueTranscription(combined, tabId);
                }
            } else {
                preRoll = chunk;
            }
        };

        audioNode.connect(workletNode, 0, 0);
        rawNode.connect(workletNode, 0, 1);
    } catch (e) {
        if (token === captureToken) console.error('AudioWorklet init error:', e);
    }
}

// Merge chunks into one array
function combineFloat32Arrays(arrays) {
    let totalLength = arrays.reduce((acc, val) => acc + val.length, 0);
    let result = new Float32Array(totalLength);
    let offset = 0;
    for (let arr of arrays) {
        result.set(arr, offset);
        offset += arr.length;
    }
    return result;
}

function enqueueTranscription(audio, tabId) {
    // Skip speech while the model is still loading
    if (!transcriber) return;
    transcriptionQueue.push({ audio, tabId });
    processQueue();
}

// Transcribe one batch at a time
async function processQueue() {
    if (isTranscribing || transcriptionQueue.length === 0) return;
    isTranscribing = true;

    // Merge waiting phrases of the same tab into one Whisper window to catch up
    const first = transcriptionQueue.shift();
    const parts = [first.audio];
    let length = first.audio.length;
    while (transcriptionQueue.length > 0 && transcriptionQueue[0].tabId === first.tabId
        && length + transcriptionQueue[0].audio.length <= WHISPER_WINDOW) {
        length += transcriptionQueue[0].audio.length;
        parts.push(transcriptionQueue.shift().audio);
    }

    currentTranscription = transcribeAndTranslate(parts.length > 1 ? combineFloat32Arrays(parts) : parts[0], first.tabId);
    await currentTranscription;
    isTranscribing = false;
    processQueue();
}

// Speech to text, then translate
async function transcribeAndTranslate(audioData, tabId) {
    const model = transcriber;
    if (!model) return;

    try {
        const result = await model(audioData, {
            language: currentSettings.sourceLang,
            task: 'transcribe',
            // Stop hallucination loops early instead of running to 448 tokens
            max_new_tokens: Math.min(440, 16 + Math.ceil(audioData.length / SAMPLE_RATE * 15))
        });

        const originalText = result.text.trim();
        // Skip empty results
        if (!originalText || originalText === '[BLANK_AUDIO]' || originalText.length < 2) return;

        const msgId = Date.now().toString(36) + Math.random().toString(36).substring(2);
        sendToTab(tabId, { action: 'SHOW_ORIGINAL', msgId, original: originalText, pending: pendingLabel() });
        translatePhrase({ text: originalText, msgId, tabId });
    } catch (error) {
        console.error('Processing error:', error);
    }
}

function pendingLabel() {
    const waiting = currentSettings.localTranslate && translationStatus?.phase !== 'ready';
    return waiting ? '⏳ Waiting for translation model...' : '⏳ Translating...';
}

function sendTranslation(item, text, isError = false) {
    sendToTab(item.tabId, { action: 'UPDATE_TRANSLATION', msgId: item.msgId, translated: text, isError });
}

function translatePhrase(item) {
    const { sourceLang, targetLang, localTranslate } = currentSettings;
    if (sourceLang === targetLang) return sendTranslation(item, item.text);
    if (!localTranslate) return translateWithGoogle(item);

    const src = NLLB_CODES[sourceLang];
    const tgt = NLLB_CODES[targetLang];
    const known = (code) => code && (!translatorLanguages || translatorLanguages.has(code));
    if (!known(src) || !known(tgt)) return sendTranslation(item, '⚠ This language is not supported by local translation', true);
    if (translationStatus?.phase === 'error') return sendTranslation(item, '⚠ Local translation is unavailable', true);

    localQueue.push({ ...item, src, tgt });
    pumpLocalQueue();
}

// Send waiting phrases to the worker in one batch
function pumpLocalQueue() {
    if (localInFlight.length > 0 || !translatorLanguages || localQueue.length === 0) return;
    const { src, tgt } = localQueue[0];
    while (localInFlight.length < LOCAL_BATCH && localQueue.length > 0
        && localQueue[0].src === src && localQueue[0].tgt === tgt) {
        localInFlight.push(localQueue.shift());
    }

    const id = ++requestId;
    translatorWorker.postMessage({
        type: 'translate',
        id,
        texts: localInFlight.map(item => item.text),
        src,
        tgt,
        maxTokens: Math.min(256, 16 + Math.max(...localInFlight.map(item => item.text.length)))
    });
    // A stuck worker must not block the queue forever
    localTimer = setTimeout(() => onLocalResult({ type: 'failed', id }), LOCAL_TIMEOUT);
}

function onLocalResult(data) {
    if (data.id !== requestId || localInFlight.length === 0) return;
    clearTimeout(localTimer);
    const batch = localInFlight;
    localInFlight = [];
    batch.forEach((item, i) => {
        if (data.type === 'result') sendTranslation(item, data.texts[i]);
        else sendTranslation(item, '⚠ Translation failed', true);
    });
    pumpLocalQueue();
}

// Translations run in parallel, rows are matched by msgId
async function translateWithGoogle(item) {
    const translatedText = await freeTranslate(item.text);
    if (translatedText) sendTranslation(item, translatedText);
}

// Translate via Google Translate endpoint
async function freeTranslate(text) {
    if (!text || text.trim() === '') return '';
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${currentSettings.sourceLang}&tl=${currentSettings.targetLang}&dt=t&q=${encodeURIComponent(text)}`;
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
        const data = await response.json();
        if (data && data[0] && Array.isArray(data[0])) {
            return data[0]
                .map(item => item[0])
                .filter(Boolean)
                .join('');
        }
        return text;
    } catch (e) {
        console.error('Translate API error:', e);
        return text;
    }
}
