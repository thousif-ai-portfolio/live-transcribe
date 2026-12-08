import { Router } from 'express';
import { pool } from './db.js';
import { synthesize } from './sarvam.js';

const MAX_TEXT = 20000;
const MAX_TTS_TEXT = 2000;

const clean = (body = {}) => ({
  title: typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '',
  text: typeof body.text === 'string' ? body.text.trim() : '',
  language: typeof body.language === 'string' ? body.language.slice(0, 20) : null,
  durationMs: Number.isFinite(body.durationMs) ? Math.max(0, Math.min(2_147_483_647, Math.round(body.durationMs))) : 0,
});

const titleFrom = (text) => (text.length > 60 ? `${text.slice(0, 57)}...` : text);

const checkText = (t, res) => {
  if (!t.text) return res.status(400).json({ error: 'text is required' }), false;
  if (t.text.length > MAX_TEXT) return res.status(400).json({ error: `text is longer than ${MAX_TEXT} characters` }), false;
  return true;
};

export function apiRouter({ apiKey }) {
  const api = Router();

  // Ids are positive integers; anything else would reach Postgres as a type error.
  api.param('id', (req, res, next, id) => {
    if (!/^[1-9]\d{0,9}$/.test(id)) return res.status(404).json({ error: 'Not found' });
    next();
  });

  // List with optional search: ?q=word
  api.get('/transcriptions', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : '';
    const { rows } = q
      ? await pool.query(
          `SELECT * FROM transcriptions WHERE title ILIKE $1 OR text ILIKE $1 ORDER BY created_at DESC, id DESC LIMIT 200`,
          [`%${q.replace(/[\\%_]/g, '\\$&')}%`],
        )
      : await pool.query(`SELECT * FROM transcriptions ORDER BY created_at DESC, id DESC LIMIT 200`);
    res.json(rows);
  });

  api.get('/transcriptions/:id', async (req, res) => {
    const { rows } = await pool.query(`SELECT * FROM transcriptions WHERE id = $1`, [req.params.id]);
    rows[0] ? res.json(rows[0]) : res.status(404).json({ error: 'Not found' });
  });

  api.post('/transcriptions', async (req, res) => {
    const t = clean(req.body);
    if (!checkText(t, res)) return;
    const { rows } = await pool.query(
      `INSERT INTO transcriptions (title, text, language, duration_ms) VALUES ($1, $2, $3, $4) RETURNING *`,
      [t.title || titleFrom(t.text), t.text, t.language, t.durationMs],
    );
    res.status(201).json(rows[0]);
  });

  api.put('/transcriptions/:id', async (req, res) => {
    const t = clean(req.body);
    if (!checkText(t, res)) return;
    const { rows } = await pool.query(
      `UPDATE transcriptions SET title = $1, text = $2, updated_at = now() WHERE id = $3 RETURNING *`,
      [t.title || titleFrom(t.text), t.text, req.params.id],
    );
    rows[0] ? res.json(rows[0]) : res.status(404).json({ error: 'Not found' });
  });

  api.delete('/transcriptions/:id', async (req, res) => {
    const { rowCount } = await pool.query(`DELETE FROM transcriptions WHERE id = $1`, [req.params.id]);
    rowCount ? res.status(204).end() : res.status(404).json({ error: 'Not found' });
  });

  // Read a transcription aloud (Sarvam Bulbul text-to-speech). Returns audio/wav.
  api.post('/tts', async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'text is required' });
    const audio = await synthesize({ apiKey, text: text.slice(0, MAX_TTS_TEXT), language: req.body?.language });
    res.type('audio/wav').send(audio);
  });

  api.use((_req, res) => res.status(404).json({ error: 'Not found' }));

  return api;
}
