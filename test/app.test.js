// Run: npm test   (needs DATABASE_URL)   ·   npm run test:live   (also streams real speech through Sarvam)
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createServer } from '../server/app.js';
import { migrate, pool } from '../server/db.js';
import { createPcmResampler } from '../server/sarvam.js';

let server;
let base;
let wsBase;
const created = [];

before(async () => {
  await migrate();
  server = createServer({ apiKey: process.env.SARVAM_API_KEY || 'test-key' });
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}/api`;
  wsBase = `ws://localhost:${server.address().port}/ws`;
});

after(async () => {
  if (created.length) await pool.query('DELETE FROM transcriptions WHERE id = ANY($1)', [created]);
  await new Promise((r) => server.close(r));
  await pool.end();
});

const call = async (path, method = 'GET', body) => {
  const res = await fetch(base + path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, json, type: res.headers.get('content-type') };
};

describe('transcriptions API', () => {
  test('health reports the database is up', async () => {
    const r = await call('/health');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
  });

  test('create, read, update, delete', async () => {
    const c = await call('/transcriptions', 'POST', { text: 'कल मेरी meeting है at 10 AM', language: 'hi-IN', durationMs: 4200 });
    assert.equal(c.status, 201);
    created.push(c.json.id);
    assert.equal(c.json.text, 'कल मेरी meeting है at 10 AM');
    assert.equal(c.json.title, 'कल मेरी meeting है at 10 AM', 'title defaults to the text');
    assert.equal(c.json.language, 'hi-IN');
    assert.equal(c.json.duration_ms, 4200);

    const g = await call(`/transcriptions/${c.json.id}`);
    assert.equal(g.status, 200);
    assert.equal(g.json.id, c.json.id);

    const u = await call(`/transcriptions/${c.json.id}`, 'PUT', { title: 'Reminder', text: 'Meeting moved to 11 AM' });
    assert.equal(u.status, 200);
    assert.equal(u.json.title, 'Reminder');
    assert.equal(u.json.text, 'Meeting moved to 11 AM');
    assert.ok(new Date(u.json.updated_at) > new Date(u.json.created_at), 'updated_at moves forward');

    const d = await call(`/transcriptions/${c.json.id}`, 'DELETE');
    assert.equal(d.status, 204);
    assert.equal((await call(`/transcriptions/${c.json.id}`)).status, 404);
    assert.equal((await call(`/transcriptions/${c.json.id}`, 'DELETE')).status, 404);
  });

  test('long text gets a shortened title', async () => {
    const text = 'word '.repeat(40).trim();
    const c = await call('/transcriptions', 'POST', { text });
    created.push(c.json.id);
    assert.equal(c.json.title.length, 60);
    assert.ok(c.json.title.endsWith('...'));
  });

  test('list is newest first and search matches text and title', async () => {
    const tag = `zebra${Date.now()}`;
    const a = await call('/transcriptions', 'POST', { text: `first ${tag}` });
    const b = await call('/transcriptions', 'POST', { title: `title ${tag}`, text: 'second' });
    created.push(a.json.id, b.json.id);
    const r = await call(`/transcriptions?q=${tag}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.map((x) => x.id), [b.json.id, a.json.id]);
    assert.equal((await call(`/transcriptions?q=${tag.toUpperCase()}`)).json.length, 2, 'search ignores case');
  });

  test('search treats % and _ as plain characters', async () => {
    const c = await call('/transcriptions', 'POST', { text: `discount 100% off ${Date.now()}` });
    created.push(c.json.id);
    const pct = await call(`/transcriptions?q=${encodeURIComponent('100%')}`);
    assert.ok(pct.json.some((x) => x.id === c.json.id));
    const all = await call(`/transcriptions?q=${encodeURIComponent('%')}`);
    assert.ok(all.json.every((x) => x.text.includes('%') || x.title.includes('%')));
  });

  test('rejects missing, blank, non-string and too-long text', async () => {
    for (const body of [{}, { text: '' }, { text: '   ' }, { text: 123 }, { text: 'x'.repeat(20001) }]) {
      const r = await call('/transcriptions', 'POST', body);
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 50));
    }
    const c = await call('/transcriptions', 'POST', { text: 'keep' });
    created.push(c.json.id);
    assert.equal((await call(`/transcriptions/${c.json.id}`, 'PUT', { text: '' })).status, 400);
    assert.equal((await call(`/transcriptions/${c.json.id}`)).json.text, 'keep', 'a rejected update changes nothing');
  });

  test('bad ids are 404, not server errors', async () => {
    for (const id of ['abc', '0', '-1', '1.5', '99999999999', '999999999']) {
      assert.equal((await call(`/transcriptions/${id}`)).status, 404, id);
      assert.equal((await call(`/transcriptions/${id}`, 'PUT', { text: 'x' })).status, 404, id);
      assert.equal((await call(`/transcriptions/${id}`, 'DELETE')).status, 404, id);
    }
  });

  test('broken JSON is a 400 with a JSON error', async () => {
    const r = await call('/transcriptions', 'POST', '{not json');
    assert.equal(r.status, 400);
    assert.ok(r.json?.error);
  });

  test('unknown API routes are JSON 404s', async () => {
    const r = await call('/nope');
    assert.equal(r.status, 404);
    assert.ok(r.type.includes('json'));
  });

  test('odd durations are stored safely', async () => {
    const c = await call('/transcriptions', 'POST', { text: 'd', durationMs: -5 });
    created.push(c.json.id);
    assert.equal(c.json.duration_ms, 0);
    const c2 = await call('/transcriptions', 'POST', { text: 'd', durationMs: 'abc' });
    created.push(c2.json.id);
    assert.equal(c2.json.duration_ms, 0);
  });

  test('text-to-speech needs text', async () => {
    assert.equal((await call('/tts', 'POST', {})).status, 400);
    assert.equal((await call('/tts', 'POST', { text: '  ' })).status, 400);
  });
});

describe('live WebSocket', () => {
  test('refuses a missing or silly sample rate', async () => {
    for (const q of ['', '?rate=abc', '?rate=100', '?rate=999999', '?rate=24000&lang=xx', '?rate=24000&lang=en']) {
      const msgs = await new Promise((resolve) => {
        const got = [];
        const ws = new WebSocket(wsBase + q);
        ws.on('message', (m) => got.push(JSON.parse(m)));
        ws.on('close', () => resolve(got));
      });
      assert.equal(msgs[0]?.type, 'error', q);
      assert.equal(msgs[0]?.fatal, true, q);
    }
  });
});

describe('resampler', () => {
  test('24 kHz -> 16 kHz keeps duration across many small chunks', () => {
    const resample = createPcmResampler(24000, 16000, 7000);
    let outSamples = 0;
    for (let i = 0; i < 100; i++) {
      const chunk = Buffer.alloc(2400 * 2); // 100ms
      for (let j = 0; j < 2400; j++) chunk.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * (i * 2400 + j)) / 24000)), j * 2);
      outSamples += resample(chunk).length / 2;
    }
    assert.ok(Math.abs(outSamples - 160000) <= 2, `10s in -> ${outSamples} samples out`);
  });

  test('a 440 Hz tone survives and a 10 kHz tone is filtered out', () => {
    const rms = (rate, freq) => {
      const resample = createPcmResampler(24000, 16000, 7000);
      const input = Buffer.alloc(24000 * 2);
      for (let j = 0; j < 24000; j++) input.writeInt16LE(Math.round(10000 * Math.sin((2 * Math.PI * freq * j) / 24000)), j * 2);
      const out = resample(input);
      let sum = 0;
      for (let k = 4000; k < out.length / 2; k++) sum += out.readInt16LE(k * 2) ** 2;
      return Math.sqrt(sum / (out.length / 2 - 4000));
    };
    assert.ok(rms(24000, 440) > 6000, 'speech-band tone kept');
    assert.ok(rms(24000, 10000) < rms(24000, 440) / 2, 'above-Nyquist tone reduced');
  });

  test('empty and odd-length chunks do not throw', () => {
    const resample = createPcmResampler(48000, 16000, 7000);
    assert.equal(resample(Buffer.alloc(0)).length, 0);
    assert.doesNotThrow(() => resample(Buffer.alloc(3)));
  });
});

// Uses real Sarvam credit, so only with `npm run test:live` (or LIVE=1).
const live = (process.env.LIVE === '1' || process.env.npm_lifecycle_event === 'test:live') && process.env.SARVAM_API_KEY;
describe('live speech with Sarvam', { skip: !live && 'run `npm run test:live` (needs SARVAM_API_KEY)' }, () => {
  /** Makes speech with Sarvam TTS, streams it like the browser does, returns what came back. */
  async function roundTrip(text, rate = 24000, lang = 'hi-IN') {
    const tts = await fetch(`${base}/tts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    assert.equal(tts.status, 200);
    assert.ok(tts.headers.get('content-type').includes('audio/wav'));
    const wav = Buffer.from(await tts.arrayBuffer());
    const wavRate = wav.readUInt32LE(24);
    let pcm = wav.subarray(wav.indexOf('data') + 8);
    if (wavRate !== rate) pcm = createPcmResampler(wavRate, rate, Math.min(wavRate, rate) * 0.45)(pcm);

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}?rate=${rate}&lang=${lang}`);
      const msgs = [];
      ws.on('message', (m) => {
        const msg = JSON.parse(m);
        msgs.push(msg);
        if (msg.type === 'done') ws.close();
      });
      ws.on('close', () => resolve(msgs));
      ws.on('error', reject);
      ws.on('open', async () => {
        const chunk = (rate / 10) * 2;
        for (let i = 0; i < pcm.length; i += chunk) {
          ws.send(pcm.subarray(i, i + chunk));
          await new Promise((r) => setTimeout(r, 100));
        }
        // Stop right away, mid-silence: the last sentence's final must still arrive.
        ws.send(JSON.stringify({ type: 'stop' }));
      });
    });
  }

  test('mixed Hindi + English comes back as spoken, live', { timeout: 60000 }, async () => {
    const msgs = await roundTrip('Kal meri meeting hai subah das baje, toh please mujhe remind kar dena.');
    const partials = msgs.filter((m) => m.type === 'partial');
    const finals = msgs.filter((m) => m.type === 'final');
    assert.ok(partials.length > 3, 'words arrive while speaking');
    assert.ok(partials.some((m) => /[ऀ-ॿ]/.test(m.text)), 'live text shows the Hindi as it is spoken');
    const text = finals.map((m) => m.text).join(' ');
    assert.match(text, /meeting/i, 'English word kept in English');
    assert.match(text, /[ऀ-ॿ]/, 'Hindi words in Devanagari');
    assert.equal(finals.at(-1).language, 'hi-IN');
    assert.equal(msgs.at(-1).type, 'done');
  });

  test('works at 48 kHz too (browsers that cannot record at 24 kHz)', { timeout: 60000 }, async () => {
    const msgs = await roundTrip('Hello, I am testing real time transcription.', 48000, 'en-IN');
    const text = msgs.filter((m) => m.type === 'final').map((m) => m.text).join(' ');
    assert.match(text, /testing/i);
    assert.ok(msgs.filter((m) => m.type === 'partial').some((m) => /testing/i.test(m.text)), 'English shown live in English');
  });

  test('two recordings at once do not mix up their text', { timeout: 60000 }, async () => {
    const [a, b] = await Promise.all([
      roundTrip('My favourite colour is blue.', 24000, 'en-IN'),
      roundTrip('The train leaves at seven tonight.', 16000, 'en-IN'),
    ]);
    const ta = a.filter((m) => m.type === 'final').map((m) => m.text).join(' ');
    const tb = b.filter((m) => m.type === 'final').map((m) => m.text).join(' ');
    assert.match(ta, /blue/i);
    assert.doesNotMatch(ta, /train/i);
    assert.match(tb, /train/i);
    assert.doesNotMatch(tb, /blue/i);
  });

  test('a bad key ends the session with a clear error', { timeout: 30000 }, async () => {
    const bad = createServer({ apiKey: 'sk_invalid' });
    await new Promise((r) => bad.listen(0, r));
    try {
      const msgs = await new Promise((resolve) => {
        const got = [];
        const ws = new WebSocket(`ws://localhost:${bad.address().port}/ws?rate=24000`);
        ws.on('open', () => ws.send(Buffer.alloc(4800)));
        ws.on('message', (m) => {
          got.push(JSON.parse(m));
          if (got.at(-1).type === 'done') ws.close();
        });
        ws.on('close', () => resolve(got));
      });
      const err = msgs.find((m) => m.type === 'error');
      assert.ok(err?.fatal, 'fatal error reported');
      assert.equal(msgs.at(-1).type, 'done');
    } finally {
      await new Promise((r) => bad.close(r));
    }
  });
});
