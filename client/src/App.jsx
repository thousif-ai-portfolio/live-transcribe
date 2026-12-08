import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { startRecording } from './recorder.js';

const LANGUAGE_NAMES = {
  'hi-IN': 'Hindi', 'en-IN': 'English', 'bn-IN': 'Bengali', 'ta-IN': 'Tamil', 'te-IN': 'Telugu',
  'kn-IN': 'Kannada', 'ml-IN': 'Malayalam', 'mr-IN': 'Marathi', 'gu-IN': 'Gujarati', 'pa-IN': 'Punjabi', 'od-IN': 'Odia',
};
/** What the picker offers. The live text follows this; the final text keeps English words in English either way. */
const SPEECH_OPTIONS = [
  ['hi-IN', 'Hindi + English'],
  ['en-IN', 'English'],
  ['auto', 'Auto-detect'],
  ['bn-IN', 'Bengali'], ['ta-IN', 'Tamil'], ['te-IN', 'Telugu'], ['kn-IN', 'Kannada'], ['ml-IN', 'Malayalam'],
  ['mr-IN', 'Marathi'], ['gu-IN', 'Gujarati'], ['pa-IN', 'Punjabi'], ['od-IN', 'Odia'],
];
// localStorage can throw (blocked storage, some private modes): the picker still works, it just isn't remembered.
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* not remembered */ } },
};
const savedLanguage = () => {
  const v = store.get('speechLanguage');
  return SPEECH_OPTIONS.some(([code]) => code === v) ? v : 'hi-IN';
};

const languageName = (code) => (code || '').split('+').map((c) => LANGUAGE_NAMES[c] || c).join(' + ');

const fmtTime = (ms) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const fmtDate = (d) => new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** One audio element for the whole page, so starting a read-aloud stops the previous one. */
const player = { audio: null, url: null, owner: null, onEnd: null };
function stopPlayback() {
  player.audio?.pause();
  if (player.url) URL.revokeObjectURL(player.url);
  player.onEnd?.();
  Object.assign(player, { audio: null, url: null, owner: null, onEnd: null });
}

function Recorder({ onSaved }) {
  const [state, setState] = useState('idle'); // idle | starting | live | saving
  const [finals, setFinals] = useState([]);
  const [partial, setPartial] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [speechLanguage, setSpeechLanguage] = useState(savedLanguage);
  const [unsaved, setUnsaved] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const rec = useRef(null);
  const started = useRef(0);
  const languages = useRef([]);
  const finalsRef = useRef([]);
  const partialRef = useRef('');
  const ending = useRef(false);

  useEffect(() => {
    if (state !== 'live') return;
    const t = setInterval(() => setElapsed(Date.now() - started.current), 250);
    return () => clearInterval(t);
  }, [state]);

  // Closing the tab mid-recording would lose what was said.
  useEffect(() => {
    if (state !== 'live') return;
    const warn = (e) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [state]);

  /** Saves whatever was heard. Runs once per recording, whether the user stopped it or it ended on its own. */
  async function save() {
    const durationMs = Date.now() - started.current;
    // A sentence still in progress (no final yet) is still what the user said.
    const text = [...finalsRef.current, partialRef.current].filter(Boolean).join(' ').trim();
    partialRef.current = '';
    setPartial('');
    if (!text) {
      setNotice('Nothing was heard. Check that the right microphone is selected and try again.');
      return setState('idle');
    }
    const language = [...new Set(languages.current)].join('+') || null;
    await persist({ text, language, durationMs });
    setState('idle');
  }

  /** Saves a recording; if the server can't be reached, keeps it so "Try saving again" can retry. */
  async function persist(record) {
    try {
      await api.create(record);
      setUnsaved(null);
      setError('');
      setNotice('Saved to history.');
      onSaved();
    } catch (e) {
      setUnsaved(record);
      setError(`Could not save: ${e.message}`);
    }
  }

  async function start() {
    if (unsaved && !confirm('The last recording is not saved yet. Start a new one and discard it?')) return;
    setUnsaved(null);
    stopPlayback();
    setError('');
    setNotice('');
    setFinals([]);
    finalsRef.current = [];
    partialRef.current = '';
    setPartial('');
    setElapsed(0);
    languages.current = [];
    ending.current = false;
    setState('starting');
    try {
      rec.current = await startRecording({
        language: speechLanguage,
        onPartial: (text) => {
          partialRef.current = text;
          setPartial(text);
        },
        onFinal: (text, lang) => {
          if (lang) languages.current.push(lang);
          finalsRef.current = [...finalsRef.current, text];
          partialRef.current = '';
          setFinals(finalsRef.current);
          setPartial('');
        },
        onError: (message, fatal) => {
          setError(message);
          if (fatal) stop();
        },
        onEnded: () => {
          if (ending.current) return;
          ending.current = true;
          setError((e) => e || 'The connection closed. What was heard so far is saved.');
          setState('saving');
          save();
        },
      });
      started.current = Date.now();
      if (ending.current) return; // it already ended while starting (onEnded / fatal error)
      setState('live');
    } catch (e) {
      const denied = e?.name === 'NotAllowedError' || e?.name === 'SecurityError';
      const noMic = e?.name === 'NotFoundError';
      setError(
        denied ? 'Microphone permission was denied. Allow it from the address bar and try again.'
          : noMic ? 'No microphone was found.'
          : e?.message || 'Could not start recording.',
      );
      setState('idle');
    }
  }

  async function stop() {
    if (ending.current) return;
    ending.current = true;
    setState('saving');
    await rec.current?.stop();
    rec.current = null;
    await save();
  }

  // Leaving the page or unmounting mid-recording releases the microphone.
  useEffect(() => () => rec.current?.stop(), []);

  const live = state === 'live';
  const busy = state === 'starting' || state === 'saving';
  const hasText = finals.length > 0 || partial;
  return (
    <section className="card recorder">
      <div className="rec-head">
        <button
          className={`mic ${live ? 'live' : ''}`}
          onClick={live ? stop : start}
          disabled={busy}
          aria-label={live ? 'Stop recording' : 'Start recording'}
          title={live ? 'Stop and save' : 'Start recording'}
        >
          {live ? (
            <span className="icon-stop" />
          ) : (
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="9" y="2" width="6" height="12" rx="3" />
              <path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4M8 22h8" />
            </svg>
          )}
        </button>
        <div className="rec-text">
          <div className="rec-title" aria-live="polite">
            {state === 'idle' && 'Tap the mic and start speaking'}
            {state === 'starting' && 'Starting…'}
            {live && <>Listening <span className="timer">{fmtTime(elapsed)}</span></>}
            {state === 'saving' && 'Finishing and saving…'}
          </div>
          <div className="muted">
            {live ? 'Tap the button again to stop and save.' : 'Speak in Hindi, English, or both mixed together.'}
          </div>
        </div>
        <label className="lang-pick">
          <span className="muted">Language</span>
          <select
            value={speechLanguage}
            disabled={state !== 'idle'}
            onChange={(e) => {
              setSpeechLanguage(e.target.value);
              store.set('speechLanguage', e.target.value);
            }}
          >
            {SPEECH_OPTIONS.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
          </select>
        </label>
      </div>
      <div className={`transcript ${hasText ? '' : 'empty'}`} aria-live="polite">
        {hasText ? (
          <>
            {finals.join(' ')} <span className="partial">{partial}</span>
          </>
        ) : live ? (
          'Listening… your words will appear here as you speak.'
        ) : (
          'Your words will appear here as you speak.'
        )}
      </div>
      {error && <div className="error" role="alert">{error}</div>}
      {unsaved && state === 'idle' && (
        <button
          className="primary retry"
          disabled={retrying}
          onClick={async () => {
            setRetrying(true);
            await persist(unsaved);
            setRetrying(false);
          }}
        >
          {retrying ? 'Saving…' : 'Try saving again'}
        </button>
      )}
      {!error && notice && <div className="notice">{notice}</div>}
    </section>
  );
}

function ReadAloud({ item }) {
  const [state, setState] = useState('idle'); // idle | loading | playing
  const [error, setError] = useState('');

  useEffect(() => () => player.owner === item.id && stopPlayback(), [item.id]);

  async function toggle() {
    if (state !== 'idle') return stopPlayback();
    stopPlayback();
    setError('');
    setState('loading');
    player.owner = item.id;
    player.onEnd = () => setState('idle');
    try {
      const blob = await api.speak(item.text, item.language?.split('+')[0]);
      if (player.owner !== item.id) return; // another item started meanwhile
      player.url = URL.createObjectURL(blob);
      player.audio = new Audio(player.url);
      player.audio.onended = stopPlayback;
      await player.audio.play();
      setState('playing');
    } catch (e) {
      if (player.owner === item.id) stopPlayback();
      setError(e.message);
    }
  }

  return (
    <>
      <button onClick={toggle} disabled={state === 'loading'} title="Read aloud">
        {state === 'loading' ? 'Loading…' : state === 'playing' ? '■ Stop' : '▶ Listen'}
      </button>
      {error && <span className="error inline" role="alert">{error}</span>}
    </>
  );
}

function Item({ item, onChange, onError }) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(item.title);
  const [text, setText] = useState(item.text);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  async function save() {
    setBusy(true);
    try {
      await api.update(item.id, { title, text });
      setEditing(false);
      onChange();
    } catch (e) {
      onError(`Could not save: ${e.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!confirm('Delete this transcription? This cannot be undone.')) return;
    setBusy(true);
    try {
      await api.remove(item.id);
      onChange();
    } catch (e) {
      onError(`Could not delete: ${e.message}`);
      setBusy(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(item.text);
    } catch {
      // The Clipboard API refuses when the page is unfocused or not https; the old way still works there.
      const area = Object.assign(document.createElement('textarea'), { value: item.text });
      area.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      if (!ok) return onError('Copy is not allowed in this browser.');
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  if (editing) {
    return (
      <li className="item">
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" maxLength={200} aria-label="Title" />
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} aria-label="Text" />
        <div className="actions">
          <button className="primary" onClick={save} disabled={busy || !text.trim()}>Save</button>
          <button onClick={() => { setEditing(false); setTitle(item.title); setText(item.text); }} disabled={busy}>Cancel</button>
        </div>
      </li>
    );
  }

  return (
    <li className="item">
      <div className="item-head">
        <strong>{item.title}</strong>
        <div className="actions">
          <ReadAloud item={item} />
          <button onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
          <button onClick={() => { setTitle(item.title); setText(item.text); setEditing(true); }}>Edit</button>
          <button className="danger" onClick={remove} disabled={busy}>Delete</button>
        </div>
      </div>
      <p>{item.text}</p>
      <div className="muted meta">
        {fmtDate(item.created_at)}
        {item.duration_ms > 0 && <> · {fmtTime(item.duration_ms)}</>}
        {item.language && <> · {languageName(item.language)}</>}
        {item.updated_at !== item.created_at && <> · edited</>}
      </div>
    </li>
  );
}

function NewItem({ onDone, onError }) {
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    try {
      await api.create({ title, text });
      onDone(true);
    } catch (e) {
      onError(`Could not add: ${e.message}`);
      setBusy(false);
    }
  }
  return (
    <li className="item">
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title (optional)" maxLength={200} aria-label="Title" />
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder="Type a note" autoFocus aria-label="Text" />
      <div className="actions">
        <button className="primary" onClick={save} disabled={busy || !text.trim()}>Add</button>
        <button onClick={() => onDone(false)} disabled={busy}>Cancel</button>
      </div>
    </li>
  );
}

export default function App() {
  const [items, setItems] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const qRef = useRef(q);
  qRef.current = q;

  const load = () =>
    api.list(qRef.current).then(
      (rows) => {
        setItems(rows);
        setLoaded(true);
        setError('');
      },
      (e) => setError(`Could not load history: ${e.message}`),
    );

  useEffect(() => {
    const t = setTimeout(load, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [q]);

  // A one-off failure message should not linger once the user has moved on.
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(''), 8000);
    return () => clearTimeout(t);
  }, [error]);

  return (
    <main>
      <header>
        <h1>Live Transcribe</h1>
        <p className="muted">Real-time Hindi + English speech to text</p>
      </header>

      <Recorder onSaved={load} />

      <section className="card">
        <div className="history-head">
          <h2>History <span className="muted">({items.length})</span></h2>
          <div className="history-tools">
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label="Search history" />
            <button onClick={() => setAdding(true)} disabled={adding}>+ New</button>
          </div>
        </div>
        {error && <div className="error" role="alert">{error}</div>}
        <ul className="list">
          {adding && <NewItem onDone={(saved) => { setAdding(false); if (saved) load(); }} onError={setError} />}
          {items.map((item) => <Item key={`${item.id}-${item.updated_at}`} item={item} onChange={load} onError={setError} />)}
          {loaded && !items.length && !adding && (
            <li className="muted empty-list">{q ? 'No transcriptions match your search.' : 'No transcriptions yet. Record one above.'}</li>
          )}
        </ul>
      </section>
    </main>
  );
}
