# Live Transcribe

**Live demo:** https://live-transcribe-fifn.onrender.com (free Render instance: the first visit after a quiet spell can take about 50 seconds to wake up; allow microphone access when asked)

Real-time speech to text for **Hindi, English, or both mixed in one sentence**. The words appear on screen while you speak, and the saved text keeps each word in its own script:

> कल मेरी **meeting** है सुबह 10:00 बजे। तो **please** मुझे **remind** कर देना और **presentation** भी **ready** रखना।

Every recording is saved to PostgreSQL. The history dashboard lets you create, view, edit, search, copy and delete transcriptions, and read any of them aloud.

## Features

- **Live transcription.** Text streams in word by word as you speak, then settles into the final sentence.
- **Code-mixed speech.** Hindi and English in the same sentence come back as spoken, not translated. A language picker offers Hindi + English (default), English, Auto-detect and 9 more Indian languages.
- **History dashboard.** It covers create, view, edit, search and delete, and shows each entry's duration and detected language.
- **Read aloud.** Any transcription can be played back with Sarvam's Bulbul text-to-speech.
- **Robust recording:**
  - Pressing stop right after the last word still captures that sentence.
  - Audio spoken while the connection opens is kept.
  - A dropped connection to the speech service reconnects automatically.
  - If the server goes away mid-recording, what was said is kept and can be saved with one click.
  - A denied microphone, a missing microphone or silence each get a clear message.
- **Secure.** The API key never leaves the server, and the browser only talks to this app.

## How it works

```
Browser mic ─(AudioWorklet, PCM16, 24 kHz)─▶ WebSocket /ws ─▶ Node server ─(resample to 16 kHz)─▶ Sarvam realtime STT
     ▲                                                              │                              (saaras:v4, codemix)
     └────────────── partial / final transcripts ◀──────────────────┘
React dashboard ◀── REST /api/transcriptions ──▶ Express ──▶ PostgreSQL
```

| Piece | File | What it does |
|---|---|---|
| Mic capture | `client/public/pcm-worklet.js`, `client/src/recorder.js` | Records 24 kHz mono with echo cancellation, noise suppression and auto-gain. Browsers that can't record at 24 kHz fall back to their own rate. Sends 100 ms PCM16 chunks. |
| Live relay | `server/app.js` | One WebSocket per recording. Validates the sample rate and language, relays transcripts, waits for the last sentence on stop, and caps a session at 30 minutes. |
| Speech service | `server/sarvam.js` | Holds audio while connecting, reconnects with backoff, ends at once on a bad key, and flushes the final sentence on stop. A stateful low-pass resampler converts audio to 16 kHz without clicks at chunk boundaries. |
| API + DB | `server/routes.js`, `server/db.js` | CRUD with input validation (ids, empty and oversized text, `%`/`_` in search), plus text-to-speech. The table is created on startup. |
| UI | `client/src/App.jsx` | Recorder, live text, history, editing, read-aloud and error states. |

### Things measured along the way

- **The last sentence needs a pause.** Sarvam only closes a sentence after hearing ~1.5 s of silence; ending the audio alone doesn't. So on stop the server sends 2 s of silence first, and the last sentence comes back ~0.3 s later.
- **Live text depends on the language setting.** With `auto`, live text for Hindi speech showed English guesses until the sentence ended. With `hi-IN`, the Hindi appears word by word. Either way, the final text keeps English words in English (`mode=codemix`).
- **Sarvam takes 8 or 16 kHz only.** The browser records at 24 kHz and the server converts.

## Stack

| Part | Choice |
|---|---|
| Frontend | React 18 + Vite |
| Backend | Node.js 20+, Express 5, `ws` |
| Database | PostgreSQL (`pg`) |
| Speech to text | Sarvam AI realtime STT, `saaras:v4`, codemix |
| Text to speech | Sarvam AI Bulbul v3 |

## API

| Method | Path | Does |
|---|---|---|
| GET | `/api/health` | Server and database check |
| GET | `/api/transcriptions?q=` | List, newest first, optional search over title and text |
| GET | `/api/transcriptions/:id` | One transcription |
| POST | `/api/transcriptions` | Create `{ text, title?, language?, durationMs? }` |
| PUT | `/api/transcriptions/:id` | Update `{ title, text }` |
| DELETE | `/api/transcriptions/:id` | Delete |
| POST | `/api/tts` | `{ text, language? }` → `audio/wav` |
| WS | `/ws?rate=24000&lang=hi-IN` | Send binary PCM16 chunks, then `{"type":"stop"}`. Receive `partial`, `final`, `error` and `done`. |

## Run locally

Requires Node 20.12+, Docker, and a Sarvam API key from https://dashboard.sarvam.ai (the free tier is enough).

```bash
cp .env.example .env          # put your SARVAM_API_KEY in it
docker compose up -d          # Postgres on port 5433
npm install
npm run dev                   # http://localhost:5173
```

Production build: `npm run build && npm start`, which serves everything on http://localhost:3001.

## Tests

```bash
npm test             # API, validation, WebSocket checks, resampler (15 checks, no Sarvam credit used)
npm run test:live    # all 19: also streams real speech through Sarvam (Hindi + English, 48 kHz input,
                     # two recordings at once, stopping right after the last word, bad key)
```

## Deploy (Render, free)

1. Push this repository to GitHub.
2. On https://render.com choose **New → Blueprint** and pick the repository. `render.yaml` creates the web service (Docker) and a free PostgreSQL database and connects them.
3. Enter your `SARVAM_API_KEY` when asked.

The microphone needs HTTPS, which Render provides. Free services sleep when idle, so the first visit can take about 30 seconds.

## Why Sarvam instead of a self-hosted model

The brief prefers a self-deployed open-source speech service. I chose Sarvam's hosted `saaras:v4` for this version because:

- It has a `codemix` mode built for Hindi + English in one sentence, keeping English words in Latin script (`कल मेरी meeting है`). Open-source models I would host myself (Whisper, IndicConformer) usually transliterate or translate the English words, and Whisper is not streaming by design.
- It streams partial results over a WebSocket, so text appears while you speak, without needing a GPU server to host a model.
- It is what I already use in production work, so I could focus the assignment on the real-time pipeline, storage and dashboard.

The provider sits behind one small interface (`openSarvam` in `server/sarvam.js`: `write`, `end`, `close`, plus partial and final callbacks), so a self-hosted model can be added behind the same interface without touching the browser or the database code.

## Possible next steps

- A self-hosted open-source model (for example AI4Bharat IndicConformer or Whisper) as a second provider behind the same `openSarvam` interface
- Per-sentence timestamps and speaker labels
- Sign-in, so each user sees only their own history
