const PREFERRED_RATE = 24000;

/** Mic -> AudioContext. 24 kHz is asked for; browsers that can't (Firefox with a 48k mic) get their own rate. */
async function openMic() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('This browser cannot record audio here. Use Chrome or Edge over https or localhost.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const Ctx = window.AudioContext || window.webkitAudioContext;
  for (const options of [{ sampleRate: PREFERRED_RATE }, {}]) {
    let ctx;
    try {
      ctx = new Ctx(options);
      // getUserMedia's await ends the click's user-gesture window, so the context
      // can come back suspended and never deliver audio. Resume before wiring.
      if (ctx.state === 'suspended') await ctx.resume();
      const source = ctx.createMediaStreamSource(stream);
      return { stream, ctx, source };
    } catch (err) {
      ctx?.close().catch(() => {});
      if (!options.sampleRate) {
        stream.getTracks().forEach((t) => t.stop());
        throw err;
      }
    }
  }
}

/**
 * Streams the microphone to the server over a WebSocket and reports live transcripts back.
 * language: 'hi-IN' (Hindi + English), 'en-IN', 'auto', …
 * Handlers: onPartial(text), onFinal(text, language), onError(message, fatal), onEnded()
 * onEnded fires when the session ends without stop() being called (server or network closed it).
 * Returns { stop } — stop() resolves once the server has sent the last final transcript.
 */
export async function startRecording({ language, onPartial, onFinal, onError, onEnded }) {
  const { stream, ctx, source } = await openMic();
  let node;
  let ws;
  let stopping = false;

  const release = () => {
    try {
      source.disconnect();
      node?.disconnect();
    } catch {
      // already disconnected
    }
    stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
  };

  try {
    await ctx.audioWorklet.addModule('/pcm-worklet.js');
    node = new AudioWorkletNode(ctx, 'pcm-worklet');

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws?rate=${ctx.sampleRate}&lang=${encodeURIComponent(language)}`);
    ws.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('Could not connect to the server.')), { once: true });
    });
  } catch (err) {
    release();
    ws?.close();
    throw err;
  }

  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));

  ws.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    if (msg.type === 'partial') onPartial(msg.text);
    else if (msg.type === 'final') onFinal(msg.text, msg.language);
    else if (msg.type === 'error') onError(msg.message, !!msg.fatal);
    else if (msg.type === 'done') resolveDone();
  };
  ws.onclose = () => {
    resolveDone();
    if (!stopping) {
      release();
      onEnded();
    }
  };

  node.port.onmessage = (e) => ws.readyState === WebSocket.OPEN && ws.send(e.data);
  source.connect(node);

  return {
    sampleRate: ctx.sampleRate,
    async stop() {
      if (stopping) return;
      stopping = true;
      release();
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stop' }));
      await Promise.race([done, new Promise((r) => setTimeout(r, 6000))]);
      ws.close();
    },
  };
}
