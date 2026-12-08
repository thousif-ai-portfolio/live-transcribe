import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { pool } from './db.js';
import { apiRouter } from './routes.js';
import { openSarvam, STT_LANGUAGES } from './sarvam.js';

const FINAL_WAIT_MS = 5000;
const MAX_SESSION_MS = 30 * 60 * 1000;

/** Builds the HTTP + WebSocket server. Kept apart from listen() so tests can start it on any port. */
export function createServer({ apiKey }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  });
  app.use('/api', apiRouter({ apiKey }));

  // Serve the built React app.
  const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), '../client/dist');
  app.use(express.static(dist));
  app.get(/^\/(?!api\/|ws$).*/, (_req, res, next) => res.sendFile(path.join(dist, 'index.html'), (err) => err && next()));

  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 && status !== 502 ? 'Something went wrong' : err.message });
  });

  const server = http.createServer(app);

  /**
   * One browser WebSocket = one live recording.
   * Browser -> server: binary PCM16 chunks at ?rate=<sampleRate>&lang=<hi-IN|en-IN|auto|…>, then {"type":"stop"}.
   * Server -> browser: {"type":"partial"|"final", text, language}, {"type":"error", message, fatal}, {"type":"done"}.
   * The Sarvam key never reaches the browser.
   */
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
  wss.on('connection', (client, req) => {
    const params = new URL(req.url, 'http://x').searchParams;
    const rate = Number(params.get('rate'));
    const language = params.get('lang') || 'hi-IN';
    if (!Number.isInteger(rate) || rate < 8000 || rate > 96000) {
      client.send(JSON.stringify({ type: 'error', message: 'Unsupported sample rate', fatal: true }));
      return client.close();
    }
    if (!STT_LANGUAGES.includes(language)) {
      client.send(JSON.stringify({ type: 'error', message: 'Unsupported language', fatal: true }));
      return client.close();
    }

    const tell = (msg) => client.readyState === client.OPEN && client.send(JSON.stringify(msg));
    let stopping = false;
    let finished = false;
    // True from Sarvam's speech_start until that utterance's final transcript arrives.
    let speaking = false;
    let doneTimer;
    let maxTimer;

    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(doneTimer);
      clearTimeout(maxTimer);
      sarvam.close();
      tell({ type: 'done' });
    };

    const sarvam = openSarvam({
      apiKey,
      inputRate: rate,
      language,
      onSpeechStart: () => (speaking = true),
      onPartial: (text) => tell({ type: 'partial', text }),
      onFinal: (text, detected) => {
        speaking = false;
        // Sarvam names the language only when it detected it ('auto'); otherwise it is the one asked for.
        if (text) tell({ type: 'final', text, language: detected || (language === 'auto' ? null : language) });
        // After stop, the final transcript of the last sentence is what we were waiting for.
        if (stopping) finish();
      },
      onError: (message, fatal) => {
        tell({ type: 'error', message, fatal });
        if (fatal) finish();
      },
    });

    const stop = () => {
      if (stopping) return;
      stopping = true;
      sarvam.end();
      // Mid-sentence: wait for its final transcript (a few hundred ms), but not forever.
      doneTimer = setTimeout(finish, speaking ? FINAL_WAIT_MS : 1500);
    };

    // A forgotten open tab should not keep a paid speech session running.
    maxTimer = setTimeout(() => {
      tell({ type: 'error', message: 'Recording stopped after 30 minutes.', fatal: false });
      stop();
    }, MAX_SESSION_MS);

    client.on('message', (data, isBinary) => {
      if (isBinary) return void (!stopping && sarvam.write(data));
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg?.type === 'stop') stop();
    });

    client.on('close', () => {
      finished = true;
      clearTimeout(doneTimer);
      clearTimeout(maxTimer);
      sarvam.close();
    });
    client.on('error', () => {});
  });

  return server;
}
