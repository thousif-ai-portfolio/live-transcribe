import WebSocket from 'ws';

/**
 * Sarvam realtime speech-to-text. The settings come from what worked in production:
 * - language 'auto' + mode 'codemix': Hindi and English in one sentence come back as spoken
 *   ("कल मेरी meeting है"), without telling the model which language is coming.
 *   Left unset, it returned an English translation instead.
 * - Sarvam takes 8 or 16 kHz only. The browser records at whatever rate it can (24 kHz asked,
 *   48 kHz on some browsers), so audio is converted to 16 kHz here on the way in.
 */
const SARVAM_URL = 'wss://api.sarvam.ai/speech-to-text-realtime/ws';
const SARVAM_RATE = 16000;
const RECONNECT_MS = 1000;
const RECONNECT_MAX_MS = 8000;
const MAX_RECONNECTS = 5;
// Audio held while (re)connecting: 30s at 16 kHz in 100ms chunks. Beyond that, oldest is dropped.
const MAX_PENDING = 300;
// 2s of silence: longer than silence_duration_ms (1.5s), so Sarvam closes the last sentence.
const FLUSH_SILENCE_FRAMES = 20;

/**
 * A stateful PCM16 rate converter. The filter and the read position carry across chunks,
 * or every chunk boundary lands a click in the speech and the words either side go missing.
 * Low-passed before decimating, because anything above the new Nyquist folds back into the speech as noise.
 */
export function createPcmResampler(fromRate, toRate, cutoffHz) {
  const ratio = fromRate / toRate;
  const dt = 1 / fromRate;
  const alpha = dt / (1 / (2 * Math.PI * cutoffHz) + dt);
  let filtered = 0;
  let previous = 0;
  let phase = 0;

  return (input) => {
    const count = input.length >> 1;
    if (count === 0) return Buffer.alloc(0);
    // The previous chunk's last sample sits at index 0, so a read position between chunks still has both neighbours.
    const samples = new Float32Array(count + 1);
    samples[0] = previous;
    for (let i = 0; i < count; i += 1) {
      filtered += alpha * (input.readInt16LE(i * 2) / 32768 - filtered);
      samples[i + 1] = filtered;
    }
    const out = [];
    while (phase <= count) {
      const index = Math.floor(phase);
      const fraction = phase - index;
      const value = samples[index] * (1 - fraction) + (samples[index + 1] ?? samples[index]) * fraction;
      out.push(Math.max(-32768, Math.min(32767, Math.round(value * 32768))));
      phase += ratio;
    }
    phase -= count;
    previous = samples[count];
    const buffer = Buffer.alloc(out.length * 2);
    out.forEach((value, i) => buffer.writeInt16LE(value, i * 2));
    return buffer;
  };
}

/**
 * Opens a Sarvam session. Handlers:
 *   onPartial(text), onFinal(text, language), onSpeechStart(), onError(message, fatal)
 * A fatal error means the session is over (bad key, no credit, could not reconnect).
 */
/**
 * Languages the picker offers. The final transcript is right in all of them (codemix keeps English
 * words in English), but the live in-progress text follows this setting. Measured on mixed speech:
 * 'hi-IN' shows the Hindi word by word, while 'auto' shows wrong English guesses until the sentence ends.
 */
export const STT_LANGUAGES = ['hi-IN', 'en-IN', 'auto', 'bn-IN', 'ta-IN', 'te-IN', 'kn-IN', 'ml-IN', 'mr-IN', 'gu-IN', 'pa-IN', 'od-IN'];

export function openSarvam({ apiKey, inputRate, language = 'hi-IN', onPartial, onFinal, onSpeechStart, onError }) {
  const query = new URLSearchParams({
    model: process.env.SARVAM_MODEL || 'saaras:v4',
    language_code: STT_LANGUAGES.includes(language) ? language : 'hi-IN',
    mode: 'codemix',
    encoding: 'linear16',
    sample_rate: String(SARVAM_RATE),
    // Sarvam's default 1000ms split ordinary thinking pauses into separate sentences.
    silence_duration_ms: '1500',
  });

  const resample = inputRate === SARVAM_RATE ? (b) => b : createPcmResampler(inputRate, SARVAM_RATE, 7000);
  let socket;
  let stopped = false;
  let failures = 0;
  let retryMs = RECONNECT_MS;
  let retryTimer;
  // Audio spoken before the socket is open is held, otherwise the first words go missing.
  let pending = [];

  const fail = (message) => {
    stop();
    onError(message, true);
  };

  const send = (payload) => {
    if (socket?.readyState === WebSocket.OPEN) return socket.send(payload);
    pending.push(payload);
    if (pending.length > MAX_PENDING) pending.shift();
  };

  function stop() {
    stopped = true;
    pending = [];
    clearTimeout(retryTimer);
    try {
      socket?.close();
    } catch {
      // already closed
    }
  }

  function connect() {
    const ws = new WebSocket(`${SARVAM_URL}?${query}`, { headers: { 'API-SUBSCRIPTION-KEY': apiKey } });
    socket = ws;
    let heardBack = false;

    ws.on('open', () => {
      for (const p of pending) ws.send(p);
      pending = [];
    });

    ws.on('message', (raw) => {
      if (stopped) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg?.event === 'error') {
        const text = msg?.message || msg?.code || 'Sarvam error';
        // A refused key or empty wallet is refused on every reconnect too: end once instead of looping.
        if (/subscription|unauthori[sz]ed|forbidden|credit|quota|balance|payment/i.test(`${msg?.code} ${text}`)) {
          return fail(`Speech service refused the request: ${text}`);
        }
        return onError(text, false);
      }
      heardBack = true;
      const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
      if (msg.event === 'transcript.partial' && text) onPartial(text);
      else if (msg.event === 'transcript.final') onFinal(text, msg.language || null);
      else if (msg.event === 'vad.speech_start') onSpeechStart?.();
    });

    // Measured in production: Sarvam sometimes refuses or drops a connection. It is opened again,
    // holding the audio meanwhile, but not forever.
    ws.on('close', () => {
      if (stopped || ws !== socket) return;
      if (heardBack) {
        failures = 0;
        retryMs = RECONNECT_MS;
      }
      failures += 1;
      if (failures > MAX_RECONNECTS) return fail('Lost connection to the speech service.');
      retryTimer = setTimeout(() => !stopped && connect(), retryMs);
      retryMs = Math.min(retryMs * 2, RECONNECT_MAX_MS);
    });

    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401 || res.statusCode === 403) fail('Speech service rejected the API key.');
      else ws.emit('close');
    });

    // Failures surface through 'close'; an unheard 'error' would crash the process.
    ws.on('error', () => {});
  }

  connect();

  return {
    write(pcm16) {
      if (stopped) return;
      const converted = resample(Buffer.from(pcm16));
      if (converted.length > 0) send(JSON.stringify({ event: 'audio_input', audio: converted.toString('base64') }));
    },
    end() {
      if (stopped) return;
      // Measured: audio_end alone does not flush the sentence in progress; Sarvam only finalises
      // a sentence after it hears a pause. Stopping right after the last word would lose it.
      // So hand it a pause (longer than silence_duration_ms) in 100ms frames, then end.
      const silence = Buffer.alloc((SARVAM_RATE / 10) * 2).toString('base64');
      for (let i = 0; i < FLUSH_SILENCE_FRAMES; i++) send(JSON.stringify({ event: 'audio_input', audio: silence }));
      send(JSON.stringify({ event: 'audio_end' }));
    },
    close: stop,
  };
}

const TTS_LANGUAGES = ['hi-IN', 'en-IN', 'bn-IN', 'ta-IN', 'te-IN', 'kn-IN', 'ml-IN', 'mr-IN', 'gu-IN', 'pa-IN', 'od-IN'];

/**
 * Sarvam text-to-speech (Bulbul v3) for "read aloud". Returns WAV bytes.
 * Devanagari in the text means Hindi voice rules; otherwise Indian English.
 */
export async function synthesize({ apiKey, text, language }) {
  const lang = TTS_LANGUAGES.includes(language) ? language : /[ऀ-ॿ]/.test(text) ? 'hi-IN' : 'en-IN';
  const res = await fetch('https://api.sarvam.ai/text-to-speech', {
    method: 'POST',
    headers: { 'api-subscription-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      target_language_code: lang,
      model: 'bulbul:v3',
      speaker: process.env.SARVAM_SPEAKER || 'shruti',
      speech_sample_rate: 24000,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body?.audios?.length) {
    throw Object.assign(new Error(body?.error?.message || `Text-to-speech failed (${res.status})`), { status: 502 });
  }
  return Buffer.from(body.audios[0], 'base64');
}
