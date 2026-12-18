import { pipeline, env } from './transformers.js';

env.allowLocalModels = false;
// ONNX Runtime files are packaged next to this script
env.backends.onnx.wasm.wasmPaths = new URL('./', import.meta.url).href;

let translator = null;

self.onmessage = async ({ data }) => {
    if (data.type === 'load') {
        try {
            translator = await pipeline('translation', data.modelId, {
                // NLLB gives broken output on WebGPU in this version, int8 on CPU is reliable
                device: 'wasm',
                dtype: 'q8',
                progress_callback: (progress) => self.postMessage({ type: 'progress', data: progress })
            });
            self.postMessage({ type: 'ready', languages: translator.tokenizer.language_codes });
        } catch (err) {
            self.postMessage({ type: 'error', message: err.message || String(err) });
        }
    } else if (data.type === 'translate') {
        try {
            const output = await translator(data.texts, {
                src_lang: data.src,
                tgt_lang: data.tgt,
                max_new_tokens: data.maxTokens
            });
            self.postMessage({ type: 'result', id: data.id, texts: output.map(item => item.translation_text) });
        } catch (err) {
            self.postMessage({ type: 'failed', id: data.id, message: err.message || String(err) });
        }
    }
};
