// Minimal Vikunja REST client used by rules. Zero dependencies.
// API reference: <VIKUNJA_URL>/api/v1/docs

export function createClient(baseUrl, token) {
  const root = `${baseUrl.replace(/\/$/, '')}/api/v1`;

  async function call(method, path, body) {
    // SQLite allows one writer at a time; Vikunja surfaces a collision with a
    // concurrent write (yours in the UI, or another rule) as a 500. Retry those.
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(root + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
      if (res.ok) return data;
      if (res.status >= 500 && attempt < 5) { await new Promise((r) => setTimeout(r, 150 * 2 ** attempt)); continue; }
      throw Object.assign(new Error(`${method} ${path} -> ${res.status}: ${data?.message || text}`), { status: res.status });
    }
  }

  /** GET every page of a list endpoint (Vikunja caps pages at 50). */
  async function all(path) {
    const out = [];
    for (let page = 1; page < 1000; page++) {
      const batch = (await call('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=50&page=${page}`)) || [];
      out.push(...batch);
      if (batch.length < 50) return out;
    }
    return out;
  }

  /** Your permission on a project or task: 0 read, 1 write, 2 admin (Vikunja's X-Max-Permission). */
  async function permission(path) {
    const res = await fetch(root + path, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw Object.assign(new Error(`GET ${path} -> ${res.status}`), { status: res.status });
    return Number(res.headers.get('x-max-permission') ?? 0);
  }

  const api = {
    call,
    all,
    permission,
    me: () => call('GET', '/user'),
    getTask: (id) => call('GET', `/tasks/${id}`),
    /** Vikunja's update replaces the whole task, so merge onto the current state. */
    updateTask: async (id, changes) => call('POST', `/tasks/${id}`, { ...(await api.getTask(id)), ...changes }),
    comment: (taskId, comment) => call('PUT', `/tasks/${taskId}/comments`, { comment }),
    assign: (taskId, userId) => call('PUT', `/tasks/${taskId}/assignees`, { user_id: userId }),
    findUser: async (query) => (await call('GET', `/users?s=${encodeURIComponent(query)}`))?.[0] ?? null,
    /** Returns the label with this title, creating it if needed. */
    ensureLabel: async (title, hexColor = 'e2445c') => {
      const found = (await call('GET', `/labels?s=${encodeURIComponent(title)}`)) || [];
      return found.find((l) => l.title.toLowerCase() === title.toLowerCase())
        ?? call('PUT', '/labels', { title, hex_color: hexColor });
    },
    addLabel: async (taskId, title, hexColor) => {
      const label = await api.ensureLabel(title, hexColor);
      const task = await api.getTask(taskId);
      if ((task.labels || []).some((l) => l.id === label.id)) return label;
      await call('PUT', `/tasks/${taskId}/labels`, { label_id: label.id });
      return label;
    },
  };
  return api;
}

// Vikunja priorities are numbers.
export const PRIORITY = { unset: 0, low: 1, medium: 2, high: 3, urgent: 4, do_now: 5 };
