// Minimal JSON fetch helper shared across pages.
window.api = {
  // Errors carry the HTTP status and the server's error code (if any).
  fail(r, data) {
    const e = new Error((data && data.error) || r.statusText);
    e.status = r.status;
    e.code = data && data.code;
    return e;
  },
  async get(path) {
    const r = await fetch(path);
    if (!r.ok) throw this.fail(r, await r.json().catch(() => ({})));
    return r.json();
  },
  async send(method, path, body) {
    const r = await fetch(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw this.fail(r, data);
    return data;
  },
  post(path, body) { return this.send('POST', path, body); },
  patch(path, body) { return this.send('PATCH', path, body); },
  put(path, body) { return this.send('PUT', path, body); },
};
