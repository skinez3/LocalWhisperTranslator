# Privacy Policy — Local Whisper Translator

Last updated: November 20, 2026

## What the extension does
Local Whisper Translator shows live subtitles and translations for audio playing in a browser tab that the user explicitly starts it on.

## Data processing
- **Tab audio** is captured only after the user clicks "Start" and only for the active tab. It is processed locally on the user's device by the Whisper speech recognition model (via WebGPU). Audio is never recorded, stored or sent anywhere.
- **Recognized text** of each phrase is sent to Google Translate (translate.googleapis.com) to translate it into the language selected by the user. This is the only data that leaves the device. Google's handling of this data is governed by the Google Privacy Policy: https://policies.google.com/privacy
- **Model weights** are downloaded once from Hugging Face (huggingface.co) and cached in the browser. No user data is sent to Hugging Face.
- **Settings** (model size, audio and translation languages) are stored locally using Chrome storage and never leave the device.

## What we do not do
- We do not collect, store or have access to any personal data, audio or subtitles.
- We do not use analytics, tracking or advertising.
- We do not sell or transfer user data to third parties, except sending recognized text to Google Translate as described above, which is required for the translation feature.

## Open source
The full source code is available at https://github.com/skinez3/LocalWhisperTranslator

## Contact
Questions about this policy: kris.kommer@gmail.com
