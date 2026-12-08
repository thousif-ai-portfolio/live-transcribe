async function request(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('Cannot reach the server. Check your connection.');
  }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
  return res;
}

const json = (res) => (res.status === 204 ? null : res.json());

export const api = {
  list: (q = '') => request(`/transcriptions${q ? `?q=${encodeURIComponent(q)}` : ''}`).then(json),
  create: (body) => request('/transcriptions', { method: 'POST', body }).then(json),
  update: (id, body) => request(`/transcriptions/${id}`, { method: 'PUT', body }).then(json),
  remove: (id) => request(`/transcriptions/${id}`, { method: 'DELETE' }).then(json),
  speak: (text, language) => request('/tts', { method: 'POST', body: { text, language } }).then((r) => r.blob()),
};
