# Local Whisper Translator

[![Chrome Web Store](https://img.shields.io/badge/Get_it_on-Chrome_Web_Store-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/oflafdpfliminaepaalpfpckloogidlm?utm_source=item-share-cb)

**Local Whisper Translator** is a Chrome extension that adds live subtitles and translation to any audio playing in a browser tab, whether it's a YouTube video, a stream, a podcast or an online lecture. Speech recognition is done by OpenAI's **Whisper** neural network, which runs **locally on the user's GPU via WebGPU or CPU**. No audio leaves the computer, and there are no API keys, accounts or subscriptions.

<div style="overflow-x: auto; padding: 10px 0;">
   <img src="images/icon.png" height="200" style="margin-right: 10px;" />
</div>
<table>
  <tr>
     <td><img src="images/Translator2.jpg" width="300"></td>
     <td><img src="images/Translator3.jpg" width="300"></td>
  </tr>
</table>

## Key Features

### Local Speech Recognition
* **Whisper in the Browser:** The model runs right inside Chrome on **WebGPU** through Transformers.js and ONNX Runtime Web.
* **Private by Design:** Tab audio is processed on your machine and never sent to any server.
* **Choice of Models:** Choose speed or accuracy:
  * **Tiny:** fastest, least accurate
  * **Base:** fast
  * **Small:** balanced
  * **Large v3 Turbo:** most accurate (default, larger download)
* **One-Time Download:** Model weights are downloaded from Hugging Face on first use and cached by the browser.

### Live Translation
* **99 Languages:** Pick the language of the audio and the language you want to read, from Estonian to Japanese.
* **Original + Translation:** Every phrase shows the recognized text first, and the translation appears beneath it a moment later.
* **Translation History:** A draggable, resizable sidebar keeps the whole conversation so you can scroll back at any time.

### Works on Any Tab
* Captures audio from the active tab with the `tabCapture` API, and the tab stays audible while it's being translated.
* Works on YouTube, Twitch, video calls in the browser, online courses and any other site that plays sound.
* Settings can be changed on the fly, and switching the model reloads it without restarting the capture.

## How It Works
* **Smart Phrase Splitting:** A custom `AudioWorklet` measures volume on the unprocessed signal and cuts the stream at natural pauses. An adaptive threshold relative to the phrase peak separates speech from background music.
* **No Lost Syllables:** A pre-roll buffer keeps the audio right before speech starts, so the first word isn't cut off.
* **Catch-Up Batching:** If phrases pile up, they are merged into a single 30-second Whisper window and processed in one pass, because Whisper costs the same for any input up to 30 s.
* **GPU Optimizations:**
  * The encoder uses **fp16** when the GPU supports `shader-f16` and falls back to fp32 otherwise. The decoder is **q4**-quantized for fast token generation.
  * GPU shaders are compiled during a warm-up pass, so the first real phrase isn't delayed.
  * The extension asks for the high-performance (discrete) GPU on laptops.
* **Hallucination Guard:** The token limit is scaled to the length of the audio, so Whisper can't get stuck in repetition loops.

## Privacy
* **Audio:** Never leaves your computer. All speech recognition happens locally.
* **Recognized text:** Only the final text of each phrase is sent to Google Translate to be translated.
* **No tracking:** No accounts, analytics or data collection.

## Requirements
* Google Chrome **116+** (or another Chromium browser with WebGPU)
* A GPU with **WebGPU** support
* Enough free memory for the chosen model (Large v3 Turbo is the heaviest)

## Installation

**From the Chrome Web Store (recommended):**
[Install Local Whisper Translator](https://chromewebstore.google.com/detail/oflafdpfliminaepaalpfpckloogidlm?utm_source=item-share-cb)

**From source:**
1. Clone this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the project folder.

## Usage
1. Open a tab that plays audio (for example, a YouTube video).
2. Click the extension icon and choose the model, the audio language and the translation language.
3. Press **Start Translator**. The sidebar appears, and the model loads (the first time this includes a download).
4. When you see "Model is ready", subtitles start appearing as people speak.
5. Press **Stop** or the ✖ in the sidebar to finish.

## Tech Stack
* **Chrome Extension Manifest V3:** service worker, offscreen document, `tabCapture`, `scripting`, `storage`
* **[Transformers.js](https://github.com/huggingface/transformers.js) v3** with **ONNX Runtime Web** (WebGPU backend)
* **Whisper** ONNX models from [onnx-community](https://huggingface.co/onnx-community) on Hugging Face
* **Web Audio API:** `AudioWorklet`, `DynamicsCompressor`, `GainNode`
