'use strict';

/* Voice Assistant: phone and PC app.
 * Records voice (sent as audio for Whisper on your PC, or Chrome's instant text),
 * takes photos, lets you add and edit tasks by hand, keeps everything on the
 * device until the backend confirms it, and shows today, the week, notes and a review. */

(() => {
  const KEYS = { settings: 'va.settings', cache: 'va.cache', queue: 'va.queue', failed: 'va.failed' };
  const LOCALE = 'en-GB';
  const MAX_RECORD_SEC = 600;

  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } };

  let settings = Object.assign({ url: '', token: '', lang: 'en-GB', voice: 'whisper' }, load(KEYS.settings, {}));
  let cache = Object.assign({ tasks: [], notes: [], categories: [], photos: [], pending: [], workerSeen: '', aiMode: '', syncedAt: '' }, load(KEYS.cache, {}));
  let noteFilter = 'all';                 // 'all', '' (no category) or a category name
  let selecting = null;                   // null, 'tasks' or 'notes': choosing several items at once
  const selected = new Set();
  let queue = load(KEYS.queue, []);        // small text jobs: capture, status, update, add
  let failed = load(KEYS.failed, []);
  let outbox = [];                         // photos and voice recordings, kept in IndexedDB
  let view = 'today';
  let flushing = false;
  let syncing = false;
  const expanded = new Set();
  const thumbCache = {};
  const thumbAsked = new Set();

  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const configured = () => Boolean(settings.url && settings.token);

  /* ---------------- IndexedDB: photos, audio and thumbnails ---------------- */

  const idb = (() => {
    let dbp = null;
    const open = () => dbp || (dbp = new Promise((resolve, reject) => {
      const r = indexedDB.open('voice-assistant', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('outbox', { keyPath: 'qid' }); r.result.createObjectStore('thumbs'); };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }));
    const run = async (store, mode, fn) => {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve(req && 'result' in req ? req.result : undefined);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    };
    return {
      put: (store, val, key) => run(store, 'readwrite', s => (key === undefined ? s.put(val) : s.put(val, key))),
      get: (store, key) => run(store, 'readonly', s => s.get(key)),
      del: (store, key) => run(store, 'readwrite', s => s.delete(key)),
      all: store => run(store, 'readonly', s => s.getAll()),
    };
  })();

  /* ---------------- Dates (all local time, "yyyy-MM-dd HH:mm") ---------------- */

  const pad = n => String(n).padStart(2, '0');
  const dayStr = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const stamp = d => dayStr(d) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  const parse = s => {
    const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) : null;
  };
  const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return dayStr(d); };
  const hm = s => (s ? String(s).slice(11, 16) : '');
  const today = () => dayStr(new Date());
  const longDay = s => parse(s).toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'long' });
  const shortDay = s => parse(s).toLocaleDateString(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' });
  const relDay = s => {
    const d = String(s).slice(0, 10);
    if (d === today()) return 'Today';
    if (d === addDays(today(), 1)) return 'Tomorrow';
    if (d === addDays(today(), -1)) return 'Yesterday';
    return shortDay(d);
  };
  const relDayLower = s => { const r = relDay(s); return /^(Today|Tomorrow|Yesterday)$/.test(r) ? r.toLowerCase() : r; };
  const clock = sec => Math.floor(sec / 60) + ':' + pad(Math.floor(sec % 60));
  const addMinutesHM = (t, min) => {
    const [h, m] = String(t || '09:00').split(':').map(Number);
    const total = Math.min(23 * 60 + 55, h * 60 + m + min);
    return pad(Math.floor(total / 60)) + ':' + pad(total % 60);
  };
  const minutesBetween = (a, b) => { const x = parse(a), y = parse(b); return x && y ? Math.round((y - x) / 60000) : 0; };

  /* ---------------- Backend calls ---------------- */

  async function api(action, extra, override) {
    const s = override || settings;
    let res;
    try {
      res = await fetch(s.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(Object.assign({ action: action, token: s.token }, extra || {})),
        redirect: 'follow',
      });
    } catch (e) {
      const err = new Error('Could not reach the backend. Check your connection, the URL, and that the deployment is shared with Anyone.');
      err.network = true;
      throw err;
    }
    if (!res.ok) {
      const err = new Error('The backend answered with error ' + res.status + '.');
      err.network = res.status >= 500 || res.status === 429;
      throw err;
    }
    let data;
    try { data = await res.json(); } catch (e) {
      const err = new Error('The backend URL did not return data. Check that it ends in /exec.');
      err.config = true;
      throw err;
    }
    if (!data.ok) {
      const err = new Error(data.error || 'Request failed.');
      err.config = /token/i.test(data.error || '');
      err.network = /busy/i.test(data.error || '');
      throw err;
    }
    return data;
  }

  const blobToBase64 = blob => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

  /* ---------------- Queue: nothing is lost offline ---------------- */

  function newId() { return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

  function enqueue(job) {
    job.qid = job.qid || newId();
    queue.push(job);
    save(KEYS.queue, queue);
    updateSyncState();
    flush();
  }

  async function addToOutbox(job) {
    job.qid = job.qid || newId();
    job.created = stamp(new Date());
    try { await idb.put('outbox', job); } catch (e) { toast('Could not store it on this device', String(e && e.message || e), true); return false; }
    outbox.push(job);
    updateSyncState();
    render();
    flush();
    return true;
  }

  function sendJob(job) {
    if (job.kind === 'capture') return api('capture', { text: job.text, clientId: job.qid, recordedAt: job.recordedAt });
    if (job.kind === 'status') return api('status', { id: job.id, status: job.status });
    if (job.kind === 'update') return api('update', { id: job.id, fields: job.fields });
    if (job.kind === 'add') return api('add', { clientId: job.qid, fields: job.fields });
    if (job.kind === 'note_add') return api('note_add', { clientId: job.qid, fields: job.fields });
    if (job.kind === 'note_update') return api('note_update', { id: job.id, fields: job.fields });
    if (job.kind === 'category') return api('category', { op: job.op, id: job.id, name: job.name, aliases: job.aliases });
    if (job.kind === 'note_delete') return api('note_delete', { id: job.id });
    if (job.kind === 'reminders') return api('reminders_set', { profiles: job.profiles });
    if (job.kind === 'photo_delete') return api('photo_delete', { id: job.id });
    return Promise.reject(new Error('Unknown job'));
  }

  function afterJob(job, data) {
    if (job.kind === 'capture') showResults(data);
    if ((job.kind === 'update' || job.kind === 'add') && data.result) {
      const r = data.result;
      if (job.fields && job.fields.when === 'auto' && r.task) {
        toast((job.kind === 'add' ? 'Task added: ' : 'Scheduled: ') + r.title,
          r.task.block_start ? relDay(r.task.block_start) + ', ' + hm(r.task.block_start) + '–' + hm(r.task.block_end) + '.' : 'No time block.');
      }
      if (r.message) toast(r.title, r.message, true);
    }
  }

  async function flush() {
    if (flushing || !configured() || !navigator.onLine) { updateSyncState(); return; }
    flushing = true;
    updateSyncState();
    let reachable = true;
    try {
      while (queue.length) {
        const job = queue[0];
        try {
          const data = await sendJob(job);
          queue.shift();
          save(KEYS.queue, queue);
          afterJob(job, data);
        } catch (err) {
          if (err.network) { reachable = false; break; }
          if (err.config) { reachable = false; toast('Check your settings', err.message, true); break; }
          job.tries = (job.tries || 0) + 1;
          job.error = err.message;
          if (job.tries >= 3) {
            queue.shift();
            if (job.kind === 'capture') { failed.push(job); save(KEYS.failed, failed); }
            toast(job.kind === 'capture' ? 'Could not process a recording' : 'Could not save a change', err.message, true);
          }
          save(KEYS.queue, queue);
          if (job.tries < 3) break;
        }
      }
      if (reachable) await flushOutbox();
    } finally {
      flushing = false;
      updateSyncState();
    }
    await sync();
  }

  async function flushOutbox() {
    const jobs = outbox.slice().sort((a, b) => String(a.created).localeCompare(String(b.created)));
    for (const job of jobs) {
      try {
        const data64 = await blobToBase64(job.blob);
        let res;
        if (job.kind === 'photo') {
          res = await api('photo', { clientId: job.qid, data: data64, thumb: job.thumb, caption: job.caption, area: job.area, takenAt: job.takenAt });
        } else {
          res = await api('audio', { clientId: job.qid, data: data64, mime: job.mime, seconds: job.seconds, recordedAt: job.recordedAt });
        }
        await idb.del('outbox', job.qid);
        outbox = outbox.filter(j => j.qid !== job.qid);
        if (job.kind === 'photo') {
          const id = res.result && res.result.id;
          if (id && job.thumb) { thumbCache[id] = job.thumb; idb.put('thumbs', job.thumb, id).catch(() => {}); }
          toast('Photo saved', job.caption || 'In Drive, Voice Assistant/Photos.');
        }
      } catch (err) {
        if (!err.network) {
          job.error = err.message;
          toast(job.kind === 'photo' ? 'Could not upload a photo' : 'Could not upload a recording', err.message, true);
        }
        return false;     // keep it and everything after it for the next try
      }
    }
    return true;
  }

  async function sync() {
    if (syncing || !configured() || !navigator.onLine) { updateSyncState(); return; }
    syncing = true;
    updateSyncState();
    try {
      const data = await api('sync');
      cache = { tasks: data.tasks || [], notes: data.notes || [], categories: data.categories || [], photos: data.photos || [], pending: data.pending || [],
                reminderProfiles: data.reminderProfiles || cache.reminderProfiles || null,
                workerSeen: data.workerSeen || '', aiMode: data.aiMode || '', syncedAt: stamp(new Date()) };
      applyPending();
      save(KEYS.cache, cache);
      render();
    } catch (err) {
      if (!err.network) toast('Sync failed', err.message, true);
    } finally {
      syncing = false;
      updateSyncState();
    }
  }

  /* Changes made on this device that the backend has not confirmed yet. */
  function patchTask(t, f) {
    ['title', 'details', 'area', 'due_date', 'importance'].forEach(k => { if (k in f) t[k] = f[k]; });
    if (f.when === 'time') { t.block_start = f.block_start; t.block_end = f.block_end; t._finding = false; }
    else if (f.when === 'none') { t.block_start = ''; t.block_end = ''; t._finding = false; }
    else if (f.when === 'auto') t._finding = true;
  }

  /* ---------------- Reminder levels ---------------- */

  const LEVELS = [['quiet', 'Quiet'], ['normal', 'Normal'], ['important', 'Important'], ['event', 'Big event']];
  const DEFAULT_PROFILES = {
    quiet: { daysBefore: 0, daysAt: '09:00', morning: '', before: null },
    normal: { daysBefore: 0, daysAt: '09:00', morning: '', before: 15 },
    important: { daysBefore: 0, daysAt: '09:00', morning: '07:30', before: 30 },
    event: { daysBefore: 2, daysAt: '09:00', morning: '07:30', before: 60 },
  };
  const profiles = () => Object.assign({}, DEFAULT_PROFILES, cache.reminderProfiles || {});
  const minText = m => m === 0 ? 'at the start' : m % 1440 === 0 ? (m / 1440) + (m === 1440 ? ' day' : ' days') + ' before'
    : m % 60 === 0 ? (m / 60) + (m === 60 ? ' hour' : ' hours') + ' before' : m + ' minutes before';
  function ruleText(r) {
    const parts = [];
    if (r.daysBefore > 0) parts.push(r.daysBefore + (r.daysBefore === 1 ? ' day' : ' days') + ' before at ' + r.daysAt);
    if (r.morning) parts.push('on the day at ' + r.morning);
    if (r.before !== null && r.before !== undefined && r.before !== '') parts.push(minText(Number(r.before)));
    return parts.length ? 'Alerts ' + parts.join(', ') + '.' : 'No alerts.';
  }
  const levelName = l => (LEVELS.find(x => x[0] === l) || LEVELS[1])[1];

  function localTask(job) {
    const t = { id: 'local-' + job.qid, created: stamp(new Date()), title: '', details: '', area: 'personal', status: 'open',
                due_date: '', block_start: '', block_end: '', completed_at: '', importance: 'normal', _local: true };
    patchTask(t, job.fields);
    return t;
  }

  function applyPending() {
    queue.forEach(j => {
      if (j.kind === 'status') {
        const t = cache.tasks.find(x => x.id === j.id);
        if (t) { t.status = j.status; t.completed_at = j.status === 'done' ? (j.at || stamp(new Date())) : ''; }
      } else if (j.kind === 'update') {
        const t = cache.tasks.find(x => x.id === j.id);
        if (t) patchTask(t, j.fields);
      } else if (j.kind === 'add' && !cache.tasks.some(t => t.id === 'local-' + j.qid)) {
        cache.tasks.push(localTask(j));
      } else if (j.kind === 'note_add' && !cache.notes.some(n => n.id === 'local-' + j.qid)) {
        cache.notes.unshift(localNote(j));
      } else if (j.kind === 'note_update') {
        const n = cache.notes.find(x => x.id === j.id);
        if (n) patchNote(n, j.fields);
      } else if (j.kind === 'category') {
        applyCategoryLocally(j);
      } else if (j.kind === 'reminders') {
        cache.reminderProfiles = j.profiles;
      } else if (j.kind === 'note_delete') {
        cache.notes = cache.notes.filter(n => n.id !== j.id);
      } else if (j.kind === 'photo_delete') {
        cache.photos = (cache.photos || []).filter(p => p.id !== j.id);
      }
    });
    recountCategories();
  }

  /* ---------------- Categories (same matching rules as the backend) ---------------- */

  const CAT_STOP = ['the', 'my', 'a', 'an', 'of', 'and', 'for', 'to'];
  const catWords = s => {
    const w = String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
    const kept = w.filter(x => CAT_STOP.indexOf(x) === -1);
    return kept.length ? kept : w;
  };
  const singulars = w => {
    if (w.length <= 3) return [w];
    if (/ies$/.test(w)) return [w, w.slice(0, -3) + 'y', w.slice(0, -1)];
    if (/es$/.test(w)) return [w, w.slice(0, -2), w.slice(0, -1)];
    if (/s$/.test(w) && !/(ss|us|is)$/.test(w)) return [w, w.slice(0, -1)];
    return [w];
  };
  const catVariants = s => {
    const w = catWords(s);
    if (!w.length) return [];
    const head = w.slice(0, -1);
    return singulars(w[w.length - 1]).map(l => head.concat([l]).join(' ')).concat([w.map(x => singulars(x).slice(-1)[0]).join(' ')]);
  };
  function findCategory(name) {
    const want = catVariants(name);
    if (!want.length) return null;
    return (cache.categories || []).find(c => [c.name].concat(String(c.aliases || '').split(/\s*,\s*/).filter(Boolean))
      .some(t => catVariants(t).some(v => want.indexOf(v) !== -1))) || null;
  }
  const niceName = s => { const t = String(s || '').trim().replace(/\s+/g, ' ').slice(0, 60); return t ? t.charAt(0).toUpperCase() + t.slice(1) : ''; };

  function recountCategories() {
    (cache.categories || []).forEach(c => { c.count = cache.notes.filter(n => n.category === c.name).length || c.count || 0; });
  }

  function applyCategoryLocally(j) {
    const cats = cache.categories || (cache.categories = []);
    if (j.op === 'create') {
      if (!findCategory(j.name) && !cats.some(c => c.id === 'local-' + j.qid)) cats.push({ id: 'local-' + j.qid, name: niceName(j.name), aliases: j.aliases || '', count: 0, _local: true });
    } else if (j.op === 'update') {
      const c = cats.find(x => x.id === j.id);
      if (!c) return;
      const target = cats.find(x => x.id !== c.id && catVariants(x.name).some(v => catVariants(j.name).indexOf(v) !== -1));
      const newName = target ? target.name : niceName(j.name);
      cache.notes.forEach(n => { if (n.category === c.name) n.category = newName; });
      if (target) cache.categories = cats.filter(x => x.id !== c.id);
      else { c.name = newName; c.aliases = j.aliases || ''; }
    } else if (j.op === 'delete') {
      const c = cats.find(x => x.id === j.id);
      if (!c) return;
      cache.notes.forEach(n => { if (n.category === c.name) n.category = ''; });
      cache.categories = cats.filter(x => x.id !== j.id);
    }
  }

  function categoryJob(op, fields) {
    const job = Object.assign({ kind: 'category', op: op, qid: newId() }, fields);
    applyCategoryLocally(job);
    recountCategories();
    save(KEYS.cache, cache);
    enqueue(job);
    render();
  }

  function patchNote(n, f) {
    ['title', 'body', 'area'].forEach(k => { if (k in f) n[k] = f[k]; });
    if ('category' in f) { const c = f.category ? findCategory(f.category) : null; n.category = c ? c.name : niceName(f.category); }
  }

  function localNote(job) {
    const n = { id: 'local-' + job.qid, created: stamp(new Date()), title: '', body: '', area: 'personal', tags: [], url: '', category: '', _local: true };
    patchNote(n, job.fields);
    if (!n.title) n.title = String(n.body).slice(0, 60) || 'Note';
    return n;
  }

  function setTaskStatus(id, status) {
    const t = cache.tasks.find(x => x.id === id);
    if (!t || t._local) return;
    t.status = status;
    t.completed_at = status === 'done' ? stamp(new Date()) : '';
    save(KEYS.cache, cache);
    render();
    queue = queue.filter(j => !(j.kind === 'status' && j.id === id));
    enqueue({ kind: 'status', id: id, status: status, at: t.completed_at });
  }

  function updateSyncState() {
    const btn = $('#syncBtn');
    const label = $('#syncState');
    btn.classList.remove('waiting');
    const n = queue.length + outbox.length;
    if (n) {
      label.textContent = n + ' waiting';
      btn.classList.add('waiting');
      if (!configured()) label.textContent += ', not connected';
      else if (!navigator.onLine) label.textContent += ', offline';
      else if (flushing) label.textContent = 'Sending ' + n;
      return;
    }
    if (!configured()) label.textContent = 'Not connected';
    else if (flushing || syncing) label.textContent = 'Syncing';
    else if (!navigator.onLine) label.textContent = 'Offline';
    else if (cache.syncedAt) {
      label.textContent = 'Synced ' + (cache.syncedAt.slice(0, 10) === today() ? hm(cache.syncedAt) : shortDay(cache.syncedAt));
    } else label.textContent = 'Not synced yet';
  }

  /* ---------------- Toasts ---------------- */

  function toast(title, text, bad) {
    const box = $('#toasts');
    const t = document.createElement('div');
    t.className = 'toast' + (bad ? ' bad' : '');
    t.innerHTML = '<b>' + esc(title) + '</b>' + (text ? esc(text) : '');
    t.addEventListener('click', () => t.remove());
    box.appendChild(t);
    while (box.children.length > 4) box.firstChild.remove();
    setTimeout(() => t.remove(), bad ? 8000 : 4500);
  }

  function showResults(data) {
    (data.results || []).forEach(r => {
      const whenTxt = r.block_start ? relDay(r.block_start) + ', ' + hm(r.block_start) + '–' + hm(r.block_end)
        : r.due_date ? 'Due ' + relDayLower(r.due_date) : '';
      const extra = r.message ? ' ' + r.message : '';
      if (r.kind === 'queued') toast('Saved for later', 'It will be sorted when your PC is on.');
      else if (r.kind === 'task') toast('Task added: ' + r.title, (whenTxt || 'Backlog') + '.' + extra);
      else if (r.kind === 'rescheduled') toast('Moved: ' + r.title, whenTxt + '.' + extra);
      else if (r.kind === 'note') toast('Note saved: ' + r.title, (r.category ? 'In ' + r.category + '. ' : '') + (r.tags || []).map(x => '#' + x).join(' '));
      else if (r.kind === 'category') toast('Category: ' + r.title, r.message || '');
      else if (r.kind === 'completed') toast('Marked done: ' + r.title, '');
      else if (r.kind === 'cancelled') toast('Removed: ' + r.title, '');
      else if (r.kind === 'unclear') toast('Not sure what you meant', r.title + '. ' + (r.message || ''), true);
      else if (r.kind === 'error') toast('Could not save: ' + r.title, r.message, true);
    });
    if (data.warning) toast('Saved as a plain note', data.warning, true);
  }

  /* ---------------- Rendering ---------------- */

  const openTasks = () => cache.tasks.filter(t => t.status === 'open');
  const sortKey = t => t.block_start || ((t.due_date || '9999-12-31') + ' 99:99');
  const byTime = (a, b) => sortKey(a).localeCompare(sortKey(b));
  const isLate = t => t.status === 'open' &&
    ((t.due_date && t.due_date < today()) || (t.block_start && t.block_start.slice(0, 10) < today()));
  const addTaskButton = '<p class="add-row"><button class="pill" type="button" data-add-task>Add a task by hand</button></p>';

  function taskRow(t, opts) {
    opts = opts || {};
    const done = t.status === 'done';
    const time = t._finding ? '<small>finding a slot</small>'
      : t.block_start ? esc(hm(t.block_start)) + '<small>' + esc(hm(t.block_end)) + '</small>'
      : '<small>' + (t.due_date ? 'due' : 'no time') + '</small>';
    const meta = [];
    if (t._local) meta.push('Saving');
    if (opts.showDay && t.block_start) meta.push(esc(relDay(t.block_start)));
    if (t.due_date) {
      const late = !done && t.due_date < today();
      meta.push('<span class="' + (late ? 'due-late' : '') + '">Due ' + esc(relDayLower(t.due_date)) + '</span>');
    }
    if (done && t.completed_at) meta.push('Done ' + esc(hm(t.completed_at)));
    if (!done && (t.importance === 'important' || t.importance === 'event')) meta.unshift('<span class="lvl lvl-' + t.importance + '">' + levelName(t.importance) + '</span>');
    if (!done && t.importance === 'quiet' && t.block_start) meta.push('no alerts');
    const isOpen = expanded.has(t.id) && !t._local && !selecting;
    const sel = selecting === 'tasks' && !t._local;
    return '<div class="task ' + esc(t.area) + (done ? ' done' : '') + (sel && selected.has(t.id) ? ' selected' : '') + '" data-id="' + esc(t.id) + '">' +
      '<div class="time">' + time + '</div>' +
      '<div class="body">' +
        '<button class="title" type="button" data-act="' + (sel ? 'select' : 'toggle') + '" aria-expanded="' + isOpen + '">' + esc(t.title) + '</button>' +
        (meta.length ? '<p class="meta">' + meta.join(', ') + '</p>' : '') +
        (isOpen ? '<div class="more">' +
          (t.details ? '<p>' + esc(t.details) + '</p>' : '') +
          '<p class="meta">' + (t.area === 'work' ? 'Work' : 'Personal') + ', added ' + esc(relDayLower(t.created)) + ' ' + esc(hm(t.created)) + '</p>' +
          '<div class="row-actions">' +
            '<button class="pill" type="button" data-act="edit">Edit</button>' +
            '<button class="pill" type="button" data-act="' + (done ? 'reopen' : 'done') + '">' + (done ? 'Reopen' : 'Mark done') + '</button>' +
            '<button class="pill danger" type="button" data-act="delete">Delete task</button>' +
          '</div></div>' : '') +
      '</div>' +
      (t._local ? '<span class="check" aria-hidden="true"></span>'
        : sel ? '<button class="sel" type="button" data-act="select" aria-pressed="' + selected.has(t.id) + '" aria-label="Select ' + esc(t.title) + '"><span></span></button>'
        : '<button class="check" type="button" data-act="' + (done ? 'reopen' : 'done') + '" aria-label="' +
          (done ? 'Reopen ' : 'Mark done: ') + esc(t.title) + '"><span></span></button>') +
    '</div>';
  }

  function group(title, tasks, opts, cls) {
    if (!tasks.length) return '';
    return '<div class="group ' + (cls || '') + '"><h2>' + esc(title) + '</h2>' + tasks.map(t => taskRow(t, opts)).join('') + '</div>';
  }

  function failedBlock() {
    return failed.map((f, i) =>
      '<div class="failed" data-failed="' + i + '">' +
        '<p><b>This recording could not be processed.</b> ' + esc(f.error || '') + '</p>' +
        '<blockquote>' + esc(f.text) + '</blockquote>' +
        '<div class="row-actions">' +
          '<button class="pill" type="button" data-fact="retry">Try again</button> ' +
          '<button class="pill" type="button" data-fact="copy">Copy text</button> ' +
          '<button class="pill danger" type="button" data-fact="discard">Discard</button>' +
        '</div>' +
      '</div>').join('');
  }

  function waitingBlock() {
    const local = outbox.filter(j => j.kind === 'audio');
    const items = cache.pending || [];
    if (!items.length && !local.length) return '';
    const seen = cache.workerSeen
      ? 'Your PC last checked in ' + relDayLower(cache.workerSeen) + ' at ' + hm(cache.workerSeen) + '.'
      : 'Your PC has not checked in yet. Start the worker on your PC.';
    return '<div class="group waiting"><h2>Waiting for your PC</h2>' +
      local.map(j => '<div class="waiting-item"><span class="when">' + esc(relDay(j.recordedAt)) + ' ' + esc(hm(j.recordedAt)) +
        ', on this device</span><p>Voice recording (' + clock(j.seconds) + '), uploads when online</p></div>').join('') +
      items.map(p => '<div class="waiting-item"><span class="when">' + esc(relDay(p.created)) + ' ' + esc(hm(p.created)) + '</span>' +
        '<p>' + esc(p.text) + '</p></div>').join('') +
      '<p class="review-note">' + esc(seen) + ' Recordings are turned into text and sorted when it is on.</p></div>';
  }

  function selectBar(kind) {
    if (selecting === kind) return '<div class="list-tools"><span class="sel-hint">Tap items to select them</span></div>';
    return '<div class="list-tools"><button class="text-btn" type="button" data-select-mode="' + kind + '">Select</button></div>';
  }

  function renderActionBar() {
    const bar = $('#selBar');
    document.body.classList.toggle('selecting', Boolean(selecting));
    if (!selecting) { bar.hidden = true; return; }
    const n = selected.size;
    bar.hidden = false;
    bar.innerHTML = '<span class="sel-count">' + n + ' selected</span>' +
      (selecting === 'tasks'
        ? '<button class="pill" type="button" data-bulk="done"' + (n ? '' : ' disabled') + '>Mark done</button>'
        : '<button class="pill" type="button" data-bulk="move"' + (n ? '' : ' disabled') + '>Move to…</button>') +
      '<button class="pill danger" type="button" data-bulk="delete"' + (n ? '' : ' disabled') + '>Delete</button>' +
      '<button class="text-btn" type="button" data-bulk="cancel">Done</button>';
  }

  function startSelecting(kind) {
    selecting = kind;
    selected.clear();
    expanded.clear();
    render();
  }

  function stopSelecting() {
    selecting = null;
    selected.clear();
    render();
  }

  function deleteSelected() {
    const ids = Array.from(selected);
    if (selecting === 'tasks') {
      ids.forEach(id => setTaskStatus(id, 'cancelled'));
      toast(ids.length === 1 ? 'Task deleted' : ids.length + ' tasks deleted', 'Their calendar blocks are removed.');
    } else {
      ids.forEach(id => {
        if (/^P-/.test(id)) { cache.photos = (cache.photos || []).filter(p => p.id !== id); enqueue({ kind: 'photo_delete', id: id }); }
        else { cache.notes = cache.notes.filter(n => n.id !== id); enqueue({ kind: 'note_delete', id: id }); }
      });
      recountCategories();
      save(KEYS.cache, cache);
      toast(ids.length === 1 ? 'Deleted' : ids.length + ' items deleted', 'The files go to the Drive bin, where you can restore them for 30 days.');
    }
    stopSelecting();
  }

  function renderToday() {
    const t0 = today();
    const open = openTasks();
    const late = open.filter(isLate).sort(byTime);
    const lateIds = new Set(late.map(t => t.id));
    const list = open.filter(t => !lateIds.has(t.id) && (t.block_start ? t.block_start.slice(0, 10) : t.due_date) === t0).sort(byTime);
    const done = cache.tasks.filter(t => t.status === 'done' && String(t.completed_at).slice(0, 10) === t0).sort(byTime);

    const attn = late.length === 1 ? ' needs attention' : ' need attention';
    $('#dayTitle').textContent = longDay(t0);
    $('#daySub').textContent = list.length || done.length
      ? list.length + ' to do today, ' + done.length + ' done' + (late.length ? ', ' + late.length + attn : '')
      : late.length ? late.length + attn : 'Nothing planned yet';

    let html = failedBlock() + waitingBlock();
    if (!configured()) {
      html += '<div class="empty"><strong>Connect your backend</strong>Add the backend URL and token once. ' +
        'You can record already; recordings wait on this device until you connect.' +
        '<p><button class="pill" type="button" data-open-settings>Open settings</button></p></div>';
    }
    html += group('Needs attention', late, { showDay: true }, 'late');
    html += group('Today', list);
    const anytime = open.filter(t => !t.block_start && !t.due_date && !t._finding);
    html += group('Done today', done);
    html += group('Anytime (no time limit)', anytime);
    if (configured() && !late.length && !list.length && !done.length && !anytime.length && !(cache.pending || []).length) {
      html += '<div class="empty"><strong>Nothing planned today</strong>Tap the red button and say what you need to do, ' +
        'for example: "Send the supplier report to Maria by Friday."</div>';
    }
    $('#view-today').innerHTML = selectBar('tasks') + html + (selecting ? '' : addTaskButton);
  }

  function renderWeek() {
    const t0 = today();
    const open = openTasks().filter(t => !isLate(t));
    const days = [];
    for (let i = 0; i < 7; i++) days.push(addDays(t0, i));
    const end = addDays(t0, 7);
    let html = '';
    days.forEach(d => {
      const items = open.filter(t => (t.block_start ? t.block_start.slice(0, 10) : t.due_date) === d).sort(byTime);
      const label = d === t0 ? 'Today' : d === addDays(t0, 1) ? 'Tomorrow' : longDay(d);
      html += group(label, items);
    });
    const later = open.filter(t => { const k = t.block_start ? t.block_start.slice(0, 10) : t.due_date; return k && k >= end; }).sort(byTime);
    const backlog = open.filter(t => !t.block_start && !t.due_date);
    html += group('Later', later, { showDay: true });
    html += group('Anytime (no time limit)', backlog);
    const count = open.filter(t => { const k = t.block_start ? t.block_start.slice(0, 10) : t.due_date; return k && k < end; }).length;
    $('#dayTitle').textContent = 'Next 7 days';
    $('#daySub').textContent = count ? count + (count === 1 ? ' task planned' : ' tasks planned') : 'Nothing planned';
    if (!html) html = '<div class="empty"><strong>A clear week</strong>New tasks you record will land here in free time slots.</div>';
    $('#view-week').innerHTML = selectBar('tasks') + html + (selecting ? '' : addTaskButton);
  }

  function photoItem(p, local) {
    const src = local ? p.thumb : thumbCache[p.id];
    const created = local ? p.takenAt : p.created;
    const sel = selecting === 'notes' && !local;
    return '<article class="note photo' + (sel ? ' selectable' : '') + (sel && selected.has(p.id) ? ' selected' : '') + '"' +
      (local ? ' data-local-photo="' + esc(p.qid) + '"' : ' data-photo="' + esc(p.id) + '"') + '>' +
      (sel ? '<button class="sel" type="button" data-select-item="' + esc(p.id) + '" aria-pressed="' + selected.has(p.id) + '" aria-label="Select photo"><span></span></button>' : '') +
      '<div class="thumb">' + (src ? '<img alt="" src="' + esc(src) + '">' : '<span aria-hidden="true"></span>') + '</div>' +
      '<div class="photo-text">' +
        '<h3>' + esc(p.caption || 'Photo') + '</h3>' +
        '<p class="meta">' + esc(relDay(created)) + ' ' + esc(hm(created)) + ', <span class="area-' + esc(p.area) + '">' +
          (p.area === 'work' ? 'Work' : 'Personal') + '</span>' + (local ? ', not uploaded yet' : '') + '</p>' +
        (local ? '<button class="pill danger" type="button" data-discard-photo>Discard</button>'
          : (p.url ? '<a href="' + esc(p.url) + '" target="_blank" rel="noopener">Open in Drive</a>' : '')) +
      '</div></article>';
  }

  function renderCategoryChips() {
    const cats = cache.categories || [];
    const none = cache.notes.filter(n => !n.category).length;
    if (noteFilter !== 'all' && noteFilter !== '' && !cats.some(c => c.name === noteFilter)) noteFilter = 'all';
    const chip = (value, label, count) => '<button type="button" class="chip" data-filter="' + esc(value) + '" aria-pressed="' + (noteFilter === value) + '">' +
      esc(label) + (count !== null ? ' <span>' + count + '</span>' : '') + '</button>';
    $('#catChips').innerHTML = chip('all', 'All', null) +
      cats.map(c => chip(c.name, c.name, c.count || 0)).join('') +
      (cats.length ? chip('', 'No category', none) : '');
  }

  function renderNotes() {
    renderCategoryChips();
    const q = $('#noteSearch').value.trim().toLowerCase();
    const match = s => !q || String(s).toLowerCase().indexOf(q) !== -1;
    const inFilter = n => noteFilter === 'all' || (n.category || '') === noteFilter;
    const photosToo = noteFilter === 'all';
    const items = []
      .concat(cache.notes.filter(n => inFilter(n) && match(n.title + ' ' + n.body + ' ' + (n.tags || []).join(' ') + ' ' + (n.category || ''))).map(n => ({ type: 'note', at: n.created, n })))
      .concat(photosToo ? (cache.photos || []).filter(p => match(p.caption)).map(p => ({ type: 'photo', at: p.created, n: p })) : [])
      .concat(photosToo ? outbox.filter(j => j.kind === 'photo' && match(j.caption)).map(j => ({ type: 'local', at: j.takenAt, n: j })) : [])
      .sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const nPhotos = (cache.photos || []).length + outbox.filter(j => j.kind === 'photo').length;
    $('#dayTitle').textContent = 'Notes';
    $('#daySub').textContent = cache.notes.length || nPhotos
      ? cache.notes.length + (cache.notes.length === 1 ? ' note, ' : ' notes, ') + nPhotos + (nPhotos === 1 ? ' photo' : ' photos')
      : 'Ideas and photos show up here';
    $('#notesList').innerHTML = items.length ? items.map(it => {
      if (it.type === 'photo') return photoItem(it.n, false);
      if (it.type === 'local') return photoItem(it.n, true);
      const n = it.n;
      const sel = selecting === 'notes' && !n._local;
      return '<article class="note' + (expandedNotes.has(n.id) && !selecting ? ' open' : '') + (sel ? ' selectable' : '') +
          (sel && selected.has(n.id) ? ' selected' : '') + '" data-note="' + esc(n.id) + '">' +
        (sel ? '<button class="sel" type="button" data-select-item="' + esc(n.id) + '" aria-pressed="' + selected.has(n.id) + '" aria-label="Select ' + esc(n.title) + '"><span></span></button>' : '') +
        (n.category ? '<span class="cat-label">' + esc(n.category) + '</span>' : '') +
        '<h3>' + esc(n.title) + '</h3>' +
        '<p class="meta">' + (n._local ? 'Saving, ' : '') + esc(relDay(n.created)) + ' ' + esc(hm(n.created)) + ', <span class="area-' + esc(n.area) + '">' +
          (n.area === 'work' ? 'Work' : 'Personal') + '</span>' +
          ((n.tags || []).length ? ', ' + (n.tags || []).map(x => '#' + esc(x)).join(' ') : '') + '</p>' +
        '<p class="note-body">' + esc(n.body) + '</p>' +
        '<div class="note-actions">' +
          (n.url ? '<a href="' + esc(n.url) + '" target="_blank" rel="noopener">Open in Drive</a>' : '') +
          (n._local ? '' : '<button class="pill" type="button" data-edit-note>Edit</button>' +
            '<button class="pill" type="button" data-note-task>Make it a task</button>') +
        '</div>' +
      '</article>';
    }).join('')
      : '<div class="empty"><strong>' + (q ? 'Nothing matches' : noteFilter !== 'all' ? 'Nothing in this category yet' : 'No notes yet') + '</strong>' +
        (q ? 'Try another word.' : 'Say an idea after tapping the red button, write one with "Add a note", or take a photo.') + '</div>';
    loadThumbs();
  }

  async function loadThumbs() {
    const ids = (cache.photos || []).map(p => p.id).filter(id => !thumbCache[id] && !thumbAsked.has(id));
    if (!ids.length) return;
    ids.forEach(id => thumbAsked.add(id));
    const missing = [];
    for (const id of ids) {
      try { const t = await idb.get('thumbs', id); if (t) thumbCache[id] = t; else missing.push(id); } catch (e) { missing.push(id); }
    }
    if (missing.length && configured() && navigator.onLine) {
      try {
        const r = await api('thumbs', { ids: missing.slice(0, 40) });
        Object.keys(r.thumbs || {}).forEach(id => { thumbCache[id] = r.thumbs[id]; idb.put('thumbs', r.thumbs[id], id).catch(() => {}); });
      } catch (e) { missing.forEach(id => thumbAsked.delete(id)); }
    }
    if (view === 'notes') {
      document.querySelectorAll('[data-photo]').forEach(el => {
        const src = thumbCache[el.dataset.photo];
        const box = el.querySelector('.thumb');
        if (src && box && !box.querySelector('img')) box.innerHTML = '<img alt="" src="' + esc(src) + '">';
      });
    }
  }

  function weekStart(offset) {
    const d = parse(today());
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7) + offset * 7);
    return dayStr(d);
  }

  function weekStats(offset, area) {
    const s = weekStart(offset);
    const e = addDays(s, 7);
    const inW = x => { const d = String(x || '').slice(0, 10); return d && d >= s && d < e; };
    const ts = cache.tasks.filter(t => t.area === area && t.status !== 'cancelled' && !t._local);
    const done = ts.filter(t => t.status === 'done' && inW(t.completed_at));
    return {
      added: ts.filter(t => inW(t.created)).length,
      planned: ts.filter(t => inW(t.block_start || t.due_date)).length,
      done: done.length,
      onTime: done.filter(t => {
        const deadline = t.due_date || String(t.block_end || '').slice(0, 10);
        return !deadline || String(t.completed_at).slice(0, 10) <= deadline;
      }).length,
    };
  }

  function statsTable(title, offset) {
    const row = area => {
      const s = weekStats(offset, area);
      return '<tr><td class="area-' + area + '">' + (area === 'work' ? 'Work' : 'Personal') + '</td>' +
        '<td>' + s.added + '</td><td>' + s.planned + '</td><td>' + s.done + '</td><td>' + s.onTime + '</td></tr>';
    };
    return '<div class="group"><h2>' + esc(title) + '</h2><table class="review-table"><thead><tr>' +
      '<th>Area</th><th>Added</th><th>Planned</th><th>Done</th><th>On time</th></tr></thead><tbody>' +
      row('work') + row('personal') + '</tbody></table></div>';
  }

  function renderReview() {
    const w = weekStats(0, 'work');
    const p = weekStats(0, 'personal');
    const lateNow = openTasks().filter(isLate).length;
    $('#dayTitle').textContent = 'Review';
    $('#daySub').textContent = 'Week starting ' + shortDay(weekStart(0));

    let html = '<div class="group"><h2>This week so far</h2>' +
      '<p class="big-number">' + (w.done + p.done) + ' done of ' + (w.planned + p.planned) + ' planned</p>' +
      '<p class="review-note">' + (lateNow ? lateNow + ' open ' + (lateNow === 1 ? 'task is' : 'tasks are') + ' past the deadline or missed their block.' : 'Nothing is overdue.') + '</p></div>';
    html += statsTable('This week', 0);
    html += statsTable('Last week', -1);

    const weeks = [];
    for (let i = -7; i <= 0; i++) weeks.push({ s: weekStart(i), w: weekStats(i, 'work').done, p: weekStats(i, 'personal').done });
    const max = Math.max(1, ...weeks.map(x => x.w + x.p));
    html += '<div class="group"><h2>Finished tasks, last 8 weeks</h2><div class="bars" role="img" aria-label="' +
      esc(weeks.map(x => 'Week of ' + shortDay(x.s) + ': ' + x.w + ' work, ' + x.p + ' personal').join('; ')) + '">' +
      weeks.map(x => '<div class="bar"><i class="w" style="height:' + (x.w / max * 100) + '%"></i><i class="p" style="height:' + (x.p / max * 100) + '%"></i></div>').join('') +
      '</div><div class="bar-labels">' + weeks.map(x => '<span>' + x.s.slice(8, 10) + '.' + x.s.slice(5, 7) + '</span>').join('') + '</div>' +
      '<div class="legend"><span class="lw">Work</span><span class="lp">Personal</span></div>' +
      '<p class="review-note">On time means finished on or before the deadline, or on the day of its time block when there was no deadline.</p></div>';
    $('#view-review').innerHTML = html;
  }

  function render() {
    document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== 'view-' + view; });
    document.querySelectorAll('.tab').forEach(b => {
      if (b.dataset.view === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    if (view === 'today') renderToday();
    else if (view === 'week') renderWeek();
    else if (view === 'notes') renderNotes();
    else renderReview();
    renderActionBar();
    updateSyncState();
  }

  /* ---------------- Recording ---------------- */

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const canRecordAudio = Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  const sheet = $('#sheet');
  const transcript = $('#transcript');
  const recStatus = $('#recStatus');
  const recHint = $('#recHint');
  const meter = $('#meter');
  let mode = 'text';            // 'audio' (Whisper), 'chrome' (instant text) or 'text' (typing)
  let rec = null;
  let wantListening = false;
  let committed = '';
  let interim = '';
  let recordedAt = '';
  let recStart = 0;
  let timer = null;
  let media = null;             // { stream, recorder, chunks, ctx, raf, mime }
  let wakeLock = null;
  const join = (a, b) => [a, b].map(x => String(x || '').trim()).filter(Boolean).join(' ');
  const recording = () => !sheet.hidden;

  function setRecStatus(text, paused) {
    recStatus.textContent = text;
    recStatus.classList.toggle('paused', Boolean(paused));
  }

  function setMode(m) {
    mode = m;
    sheet.dataset.mode = m;
    transcript.hidden = m === 'audio';
    meter.hidden = m !== 'audio';
    $('#typeInstead').hidden = m === 'text';
  }

  function tick() {
    const s = Math.floor((Date.now() - recStart) / 1000);
    if (mode === 'audio') {
      setRecStatus('Recording ' + clock(s));
      if (s >= MAX_RECORD_SEC) finishRecording();
    } else if (wantListening) setRecStatus('Listening ' + clock(s));
  }

  async function keepScreenOn(on) {
    try {
      if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
      else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch (e) { /* not supported or not allowed */ }
  }

  function openRecorder() {
    committed = '';
    interim = '';
    transcript.value = '';
    recordedAt = stamp(new Date());
    sheet.hidden = false;
    document.body.classList.add('recording');
    $('#recBtn').setAttribute('aria-label', 'Save recording');
    keepScreenOn(true);
    if (settings.voice !== 'chrome' && canRecordAudio) { startAudio(); return; }
    if (SR) { startChrome(); return; }
    startTyping('Voice input is not available in this browser. Type here, or use your keyboard mic (on Windows press Win + H). Tap the red button to save.');
  }

  function startTyping(hint) {
    setMode('text');
    setRecStatus('Type your note', true);
    recHint.textContent = hint || 'Type here, then tap the red button to save.';
    transcript.focus();
  }

  /* Whisper mode: record audio, the PC turns it into text */
  async function startAudio() {
    setMode('audio');
    setRecStatus('Starting microphone…', true);
    recHint.textContent = 'Speak as long as you like. Tap the red button to save; your PC turns it into text with Whisper.';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      if (!recording()) { stream.getTracks().forEach(t => t.stop()); return; }
      const mime = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find(m => MediaRecorder.isTypeSupported(m)) || '';
      const recorder = new MediaRecorder(stream, Object.assign({ audioBitsPerSecond: 32000 }, mime ? { mimeType: mime } : {}));
      const m = { stream, recorder, chunks: [], ctx: null, raf: 0, mime: recorder.mimeType || mime || 'audio/webm' };
      media = m;
      recorder.ondataavailable = e => { if (e.data && e.data.size) m.chunks.push(e.data); };   // the last chunk arrives after stop()
      recorder.start(1000);
      startMeter(stream);
      recStart = Date.now();
      clearInterval(timer);
      timer = setInterval(tick, 500);
      tick();
    } catch (err) {
      media = null;
      const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      startTyping(denied ? 'Microphone access is blocked. Allow it for this site in Chrome, or type instead.' : 'Could not start the microphone (' + (err && err.message || err) + '). Type instead.');
    }
  }

  function startMeter(stream) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const buf = new Uint8Array(analyser.fftSize);
      const bar = meter.querySelector('i');
      const draw = () => {
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
        bar.style.transform = 'scaleX(' + Math.min(1, Math.sqrt(sum / buf.length) * 4).toFixed(3) + ')';
        if (media) media.raf = requestAnimationFrame(draw);
      };
      media.ctx = ctx;
      draw();
    } catch (e) { /* the meter is a nice-to-have */ }
  }

  function stopAudio() {
    return new Promise(resolve => {
      if (!media) { resolve(null); return; }
      const m = media;
      media = null;
      cancelAnimationFrame(m.raf);
      const done = () => {
        m.stream.getTracks().forEach(t => t.stop());
        if (m.ctx) m.ctx.close().catch(() => {});
        resolve({ blob: new Blob(m.chunks, { type: m.mime }), mime: m.mime });
      };
      if (m.recorder.state === 'inactive') done();
      else { m.recorder.onstop = done; m.recorder.stop(); }
    });
  }

  /* Chrome mode: instant text from Chrome's own recogniser */
  function startChrome() {
    setMode('chrome');
    recHint.textContent = 'Tap the red button again to save. Tap the text to edit it.';
    startListening();
  }

  function startListening() {
    wantListening = true;
    if (!rec) {
      rec = new SR();
      rec.interimResults = true;
      rec.continuous = false;     // restarted on each pause; avoids Android repeating phrases
      rec.maxAlternatives = 1;
      rec.onresult = e => {
        interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) committed = join(committed, r[0].transcript);
          else interim += r[0].transcript;
        }
        transcript.value = join(committed, interim);
        transcript.scrollTop = transcript.scrollHeight;
      };
      rec.onerror = e => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
          wantListening = false;
          setRecStatus('Microphone blocked', true);
          recHint.textContent = 'Allow microphone access for this site in Chrome, or type instead. Tap the red button to save.';
        } else if (e.error === 'network') {
          wantListening = false;
          setRecStatus('Voice needs internet', true);
          recHint.textContent = 'Chrome speech needs a connection. Switch to Whisper in settings, or type instead.';
        }
      };
      rec.onend = () => {
        if (interim) { committed = join(committed, interim); interim = ''; }
        if (wantListening) setTimeout(() => { if (wantListening) { try { rec.start(); } catch (e) { /* already running */ } } }, 120);
      };
    }
    rec.lang = settings.lang || 'en-GB';
    try { rec.start(); } catch (e) { /* already running */ }
    recStart = Date.now();
    clearInterval(timer);
    timer = setInterval(tick, 500);
    tick();
  }

  function pauseListening(label) {
    wantListening = false;
    clearInterval(timer);
    if (rec) { try { rec.stop(); } catch (e) { /* not running */ } }
    if (mode === 'chrome') setRecStatus(label || 'Paused. Tap here to keep talking', true);
  }

  function closeRecorder() {
    wantListening = false;
    clearInterval(timer);
    sheet.hidden = true;
    document.body.classList.remove('recording');
    $('#recBtn').setAttribute('aria-label', 'Record');
    keepScreenOn(false);
  }

  async function finishRecording() {
    if (mode === 'audio') {
      clearInterval(timer);
      const seconds = Math.round((Date.now() - recStart) / 1000);
      const out = await stopAudio();
      closeRecorder();
      if (!out || out.blob.size < 1500 || seconds < 1) { toast('Nothing recorded', 'Tap the red button and start talking.'); return; }
      const ok = await addToOutbox({ kind: 'audio', blob: out.blob, mime: out.mime, seconds: seconds, recordedAt: recordedAt });
      if (ok) {
        toast('Recording saved (' + clock(seconds) + ')', !configured() ? 'Connect the backend in settings to send it.'
          : !navigator.onLine ? 'It uploads when you are back online.' : 'Your PC will turn it into text and sort it.');
      }
      return;
    }
    pauseListening('Saving');
    setTimeout(() => {               // give the recogniser a moment to deliver the last words
      const text = transcript.value.trim();
      closeRecorder();
      if (!text) { toast('Nothing recorded', 'Tap the red button and start talking.'); return; }
      enqueue({ kind: 'capture', text: text, recordedAt: recordedAt });
      if (!configured()) toast('Saved on this device', 'Connect the backend in settings to sort it into tasks and notes.');
      else if (!navigator.onLine) toast('Saved on this device', 'It will be sent when you are back online.');
    }, mode === 'chrome' ? 450 : 0);
  }

  function cancelRecording() {
    wantListening = false;
    if (rec) { try { rec.abort(); } catch (e) { /* not running */ } }
    stopAudio();
    closeRecorder();
  }

  /* ---------------- Task editor (no AI) ---------------- */

  const ed = $('#editor');
  let editing = null;           // task being edited, or null for a new task
  let edOriginal = null;
  const radio = name => { const r = document.querySelector('input[name="' + name + '"]:checked'); return r ? r.value : ''; };
  const setRadio = (name, value) => { document.querySelectorAll('input[name="' + name + '"]').forEach(r => { r.checked = r.value === value; }); };

  function nextHalfHour() {
    const d = new Date();
    d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
    return { date: dayStr(d), time: pad(d.getHours()) + ':' + pad(d.getMinutes()) };
  }

  function showWhenFields() {
    const w = radio('edWhen');
    $('#edTimeFields').hidden = w !== 'time';
    $('#edAutoFields').hidden = w !== 'auto';
  }

  let fromNote = null;           // note being turned into a task

  function showLevelText() {
    const l = radio('edLevel') || 'normal';
    $('#edLevelText').textContent = ruleText(profiles()[l]) + (radio('edWhen') === 'none' ? ' Only for tasks with a time block.' : '');
  }

  function openEditor(task, prefill) {
    editing = task || null;
    fromNote = prefill && prefill.noteId ? prefill.noteId : null;
    const has = task && task.block_start;
    const nh = nextHalfHour();
    $('#edHeading').textContent = task ? 'Edit task' : fromNote ? 'Make it a task' : 'New task';
    $('#edTitle').value = task ? task.title : prefill ? prefill.title : '';
    $('#edDetails').value = task ? task.details : prefill ? prefill.details : '';
    setRadio('edArea', task ? task.area : prefill ? prefill.area : 'personal');
    setRadio('edWhen', task ? (has ? 'time' : 'none') : prefill ? 'auto' : 'time');
    $('#edDate').value = has ? task.block_start.slice(0, 10) : nh.date;
    $('#edStart').value = has ? hm(task.block_start) : nh.time;
    $('#edEnd').value = has ? hm(task.block_end) : addMinutesHM(nh.time, 30);
    const len = has ? minutesBetween(task.block_start, task.block_end) : 30;
    $('#edDuration').value = ['15', '30', '45', '60', '90', '120'].indexOf(String(len)) !== -1 ? String(len) : '30';
    $('#edDue').value = task ? task.due_date : '';
    $('#edError').textContent = '';
    setRadio('edLevel', task ? (task.importance || 'normal') : 'normal');
    showLevelText();
    edOriginal = { when: radio('edWhen'), date: $('#edDate').value, start: $('#edStart').value, end: $('#edEnd').value, level: radio('edLevel') };
    showWhenFields();
    if (typeof ed.showModal === 'function') ed.showModal(); else ed.setAttribute('open', '');
    if (!task) $('#edTitle').focus();
  }

  function saveEditor() {
    const err = $('#edError');
    const title = $('#edTitle').value.trim();
    if (!title) { err.textContent = 'Give the task a title.'; $('#edTitle').focus(); return; }
    const fields = { title: title, details: $('#edDetails').value.trim(), area: radio('edArea') || 'personal', due_date: $('#edDue').value || '' };
    if (!editing || radio('edLevel') !== edOriginal.level) fields.importance = radio('edLevel') || 'normal';
    const when = radio('edWhen');
    if (when === 'time') {
      const date = $('#edDate').value, start = $('#edStart').value;
      let end = $('#edEnd').value;
      if (!date || !start) { err.textContent = 'Pick a date and a start time.'; return; }
      if (!end || end <= start) end = addMinutesHM(start, 30);
      fields.when = 'time';
      fields.block_start = date + ' ' + start;
      fields.block_end = date + ' ' + end;
      if (editing && edOriginal.when === 'time' && edOriginal.date === date && edOriginal.start === start && edOriginal.end === end) delete fields.when;
    } else if (when === 'auto') {
      fields.when = 'auto';
      fields.duration = Number($('#edDuration').value) || 30;
    } else {
      fields.when = 'none';
      if (editing && edOriginal.when === 'none') delete fields.when;
    }

    if (editing) {
      const t = cache.tasks.find(x => x.id === editing.id);
      if (t) patchTask(t, fields);
      enqueue({ kind: 'update', id: editing.id, fields: fields });
    } else {
      const job = { kind: 'add', fields: fields, qid: newId() };
      cache.tasks.push(localTask(job));
      enqueue(job);
      if (fromNote) {                 // the note became a task: remove the note
        cache.notes = cache.notes.filter(n => n.id !== fromNote);
        enqueue({ kind: 'note_delete', id: fromNote });
        recountCategories();
        toast('Moved to tasks', fields.title);
        fromNote = null;
      }
    }
    save(KEYS.cache, cache);
    ed.close();
    render();
    if (!configured()) toast('Saved on this device', 'Connect the backend in settings to send it.');
  }

  /* ---------------- Camera ---------------- */

  const camInput = $('#camInput');
  const photoDlg = $('#photoDlg');
  let pendingPhoto = null;
  let previewUrl = '';

  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => resolve({ img, url });
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that photo.')); };
      img.src = url;
    });
  }

  function scaled(img, max) {
    const w = img.naturalWidth, h = img.naturalHeight;
    const r = Math.min(1, max / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * r));
    c.height = Math.max(1, Math.round(h * r));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c;
  }

  async function onPhotoChosen(file) {
    try {
      const { img, url } = await loadImage(file);
      const full = await new Promise(res => scaled(img, 2000).toBlob(res, 'image/jpeg', 0.85));
      let thumb = scaled(img, 320).toDataURL('image/jpeg', 0.6);
      if (thumb.length > 44000) thumb = scaled(img, 220).toDataURL('image/jpeg', 0.5);
      URL.revokeObjectURL(url);
      if (!full) throw new Error('Could not process that photo.');
      pendingPhoto = { blob: full, thumb: thumb, takenAt: stamp(new Date(file.lastModified || Date.now())) };
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(full);
      $('#photoPreview').src = previewUrl;
      $('#photoCaption').value = '';
      setRadio('phArea', 'personal');
      if (typeof photoDlg.showModal === 'function') photoDlg.showModal(); else photoDlg.setAttribute('open', '');
    } catch (err) {
      toast('Photo not saved', String(err && err.message || err), true);
    }
  }

  async function savePhoto() {
    if (!pendingPhoto) return;
    const job = Object.assign({ kind: 'photo', caption: $('#photoCaption').value.trim(), area: radio('phArea') || 'personal' }, pendingPhoto);
    pendingPhoto = null;
    photoDlg.close();
    const ok = await addToOutbox(job);
    if (ok && (!configured() || !navigator.onLine)) toast('Photo saved on this device', 'It uploads when you are online and connected.');
  }

  /* ---------------- Note editor (no AI) ---------------- */

  const expandedNotes = new Set();
  const noteDlg = $('#noteDlg');
  let editingNote = null;

  function fillCategoryList() {
    $('#catOptions').innerHTML = (cache.categories || []).map(c => '<option value="' + esc(c.name) + '">').join('');
  }

  function openNoteEditor(note) {
    editingNote = note || null;
    const del = $('#noteDelete');
    del.hidden = !note;
    del.textContent = 'Delete note';
    delete del.dataset.confirm;
    fillCategoryList();
    $('#noteHeading').textContent = note ? 'Edit note' : 'New note';
    $('#noteTitle').value = note ? note.title : '';
    $('#noteBody').value = note ? note.body : '';
    setRadio('noteArea', note ? note.area : 'personal');
    $('#noteCat').value = note ? (note.category || '') : (noteFilter !== 'all' ? noteFilter : '');
    $('#noteError').textContent = '';
    showCatHint();
    if (typeof noteDlg.showModal === 'function') noteDlg.showModal(); else noteDlg.setAttribute('open', '');
    if (!note) $('#noteTitle').focus();
  }

  function showCatHint() {
    const v = $('#noteCat').value.trim();
    const c = v ? findCategory(v) : null;
    $('#catHint').textContent = !v ? 'Optional. Pick one, or type a new name to create it.'
      : c ? (c.name === v ? 'Existing category.' : 'Goes into your existing category "' + c.name + '".')
      : 'New category "' + niceName(v) + '" will be created.';
  }

  function saveNote() {
    const title = $('#noteTitle').value.trim();
    const body = $('#noteBody').value.trim();
    if (!title && !body) { $('#noteError').textContent = 'Write a title or some text.'; return; }
    const fields = { title: title || body.slice(0, 60), body: body, area: radio('noteArea') || 'personal', category: $('#noteCat').value.trim() };
    if (fields.category && !findCategory(fields.category)) {
      applyCategoryLocally({ op: 'create', name: fields.category, qid: newId() });
    }
    if (editingNote) {
      const n = cache.notes.find(x => x.id === editingNote.id);
      if (n) patchNote(n, fields);
      enqueue({ kind: 'note_update', id: editingNote.id, fields: fields });
    } else {
      const job = { kind: 'note_add', fields: fields, qid: newId() };
      cache.notes.unshift(localNote(job));
      enqueue(job);
    }
    recountCategories();
    save(KEYS.cache, cache);
    noteDlg.close();
    render();
  }

  /* ---------------- Manage categories ---------------- */

  const catDlg = $('#catDlg');

  function renderCategoryManager() {
    const cats = cache.categories || [];
    $('#catRows').innerHTML = cats.length ? cats.map(c =>
      '<div class="cat-row" data-cat="' + esc(c.id) + '">' +
        '<label>Name <input class="cat-name" type="text" value="' + esc(c.name) + '" maxlength="60"' + (c._local ? ' disabled' : '') + '></label>' +
        '<label>Also matches <input class="cat-aliases" type="text" value="' + esc(c.aliases || '') + '" placeholder="e.g. reading, novels"' + (c._local ? ' disabled' : '') + '></label>' +
        '<p class="hint">' + (c._local ? 'Saving…' : (c.count || 0) + (c.count === 1 ? ' note' : ' notes')) + '</p>' +
        (c._local ? '' : '<div class="row-actions"><button class="pill" type="button" data-cat-save>Save</button>' +
          '<button class="pill danger" type="button" data-cat-delete>Delete</button></div>') +
      '</div>').join('')
      : '<p class="hint">No categories yet. Add your first one below.</p>';
  }

  function openCategoryManager() {
    renderCategoryManager();
    $('#newCatName').value = '';
    $('#newCatAliases').value = '';
    $('#newCatHint').textContent = '';
    if (typeof catDlg.showModal === 'function') catDlg.showModal(); else catDlg.setAttribute('open', '');
  }

  /* ---------------- Reminder setup ---------------- */

  const remDlg = $('#remDlg');
  const BEFORE_OPTIONS = [['', 'Off'], ['0', 'At the start'], ['5', '5 minutes'], ['10', '10 minutes'], ['15', '15 minutes'],
    ['30', '30 minutes'], ['60', '1 hour'], ['120', '2 hours'], ['180', '3 hours']];

  function openReminderSetup() {
    const p = profiles();
    $('#remLevels').innerHTML = LEVELS.filter(l => l[0] !== 'quiet').map(([key, name]) => {
      const r = p[key];
      return '<fieldset class="rem-level" data-level="' + key + '"><legend>' + name + '</legend>' +
        '<div class="rem-row"><label>Days before <select class="r-days">' +
          [0, 1, 2, 3, 5, 7].map(n => '<option value="' + n + '"' + (Number(r.daysBefore) === n ? ' selected' : '') + '>' + (n ? n + (n === 1 ? ' day' : ' days') : 'Off') + '</option>').join('') +
        '</select></label><label>at <input class="r-days-at" type="time" value="' + esc(r.daysAt || '09:00') + '"></label></div>' +
        '<div class="rem-row"><label class="check-label"><input class="r-morning-on" type="checkbox"' + (r.morning ? ' checked' : '') + '> On the day, in the morning</label>' +
        '<label>at <input class="r-morning" type="time" value="' + esc(r.morning || '07:30') + '"></label></div>' +
        '<div class="rem-row"><label>Before the start <select class="r-before">' +
          BEFORE_OPTIONS.map(([v, t]) => '<option value="' + v + '"' + (String(r.before === null || r.before === undefined ? '' : r.before) === v ? ' selected' : '') + '>' + t + '</option>').join('') +
        '</select></label></div>' +
        '<p class="hint r-text">' + esc(ruleText(r)) + '</p></fieldset>';
    }).join('') + '<p class="hint">Quiet tasks get no alerts. Alerts come from Google Calendar on your phone.</p>';
    if (typeof remDlg.showModal === 'function') remDlg.showModal(); else remDlg.setAttribute('open', '');
  }

  function readReminderSetup() {
    const out = { quiet: DEFAULT_PROFILES.quiet };
    document.querySelectorAll('#remLevels .rem-level').forEach(fs => {
      const before = fs.querySelector('.r-before').value;
      out[fs.dataset.level] = {
        daysBefore: Number(fs.querySelector('.r-days').value) || 0,
        daysAt: fs.querySelector('.r-days-at').value || '09:00',
        morning: fs.querySelector('.r-morning-on').checked ? (fs.querySelector('.r-morning').value || '07:30') : '',
        before: before === '' ? null : Number(before),
      };
    });
    return out;
  }

  /* ---------------- Settings ---------------- */

  const dlg = $('#settings');

  function openSettings() {
    $('#setUrl').value = settings.url;
    $('#setToken').value = settings.token;
    $('#setLang').value = settings.lang;
    $('#setVoice').value = settings.voice || 'whisper';
    $('#testResult').textContent = '';
    $('#testResult').className = 'test-result';
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }

  function formSettings() {
    return { url: $('#setUrl').value.trim(), token: $('#setToken').value.trim(), lang: $('#setLang').value, voice: $('#setVoice').value };
  }

  async function testConnection() {
    const out = $('#testResult');
    const s = formSettings();
    if (!s.url || !s.token) { out.textContent = 'Fill in the URL and token first.'; out.className = 'test-result bad'; return; }
    out.textContent = 'Testing…';
    out.className = 'test-result';
    try {
      const r = await api('ping', {}, s);
      out.textContent = r.ai === 'local'
        ? 'Connected. Recordings are sorted by the AI on your PC.'
        : 'Connected. AI: ' + (r.ai === 'claude' ? 'Claude' : 'Gemini') + '.';
      out.className = 'test-result ok';
    } catch (err) {
      out.textContent = err.message;
      out.className = 'test-result bad';
    }
  }

  /* ---------------- Events ---------------- */

  document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => {
    view = b.dataset.view;
    if (selecting) { selecting = null; selected.clear(); }
    render();
    window.scrollTo(0, 0);
  }));

  $('#recBtn').addEventListener('click', () => { if (recording()) finishRecording(); else openRecorder(); });
  $('#cancelRec').addEventListener('click', cancelRecording);
  $('#typeInstead').addEventListener('click', () => {
    if (rec) { wantListening = false; try { rec.abort(); } catch (e) { /* not running */ } }
    stopAudio();
    clearInterval(timer);
    startTyping();
  });
  recStatus.addEventListener('click', () => { if (recording() && mode === 'chrome' && !wantListening) { committed = transcript.value.trim(); startListening(); } });
  transcript.addEventListener('input', () => {
    if (wantListening) pauseListening();
    committed = transcript.value;
    interim = '';
  });

  $('#main').addEventListener('click', e => {
    if (e.target.closest('[data-open-settings]')) { openSettings(); return; }
    if (e.target.closest('[data-add-task]')) { openEditor(null); return; }

    const fbtn = e.target.closest('[data-fact]');
    if (fbtn) {
      const i = Number(fbtn.closest('[data-failed]').dataset.failed);
      const job = failed[i];
      if (!job) return;
      if (fbtn.dataset.fact === 'copy') {
        if (navigator.clipboard) navigator.clipboard.writeText(job.text).then(() => toast('Copied', ''));
        return;
      }
      failed.splice(i, 1);
      save(KEYS.failed, failed);
      if (fbtn.dataset.fact === 'retry') enqueue({ kind: 'capture', text: job.text, recordedAt: job.recordedAt, qid: job.qid });
      render();
      return;
    }

    const disc = e.target.closest('[data-discard-photo]');
    if (disc) {
      const qid = disc.closest('[data-local-photo]').dataset.localPhoto;
      if (!disc.dataset.confirm) { disc.dataset.confirm = '1'; disc.textContent = 'Tap again to discard'; return; }
      outbox = outbox.filter(j => j.qid !== qid);
      idb.del('outbox', qid).catch(() => {});
      render();
      return;
    }

    const selMode = e.target.closest('[data-select-mode]');
    if (selMode) { startSelecting(selMode.dataset.selectMode); return; }
    if (selecting === 'notes') {
      const item = e.target.closest('[data-note], [data-photo]');
      if (item && !e.target.closest('a')) {
        const id = item.dataset.note || item.dataset.photo;
        if (!/^local-/.test(id)) { if (selected.has(id)) selected.delete(id); else selected.add(id); renderNotes(); renderActionBar(); }
        return;
      }
    }
    const toTask = e.target.closest('[data-note-task]');
    if (toTask) {
      const n = cache.notes.find(x => x.id === toTask.closest('[data-note]').dataset.note);
      if (n) openEditor(null, { noteId: n.id, title: n.title, details: n.body, area: n.area });
      return;
    }
    const chip = e.target.closest('[data-filter]');
    if (chip) { noteFilter = chip.dataset.filter; renderNotes(); return; }
    if (e.target.closest('[data-add-note]')) { openNoteEditor(null); return; }
    if (e.target.closest('[data-manage-cats]')) { openCategoryManager(); return; }
    const editNote = e.target.closest('[data-edit-note]');
    if (editNote) { openNoteEditor(cache.notes.find(n => n.id === editNote.closest('[data-note]').dataset.note)); return; }

    const note = e.target.closest('.note');
    if (note && !note.classList.contains('photo') && !e.target.closest('a')) {
      const id = note.dataset.note;
      if (expandedNotes.has(id)) expandedNotes.delete(id); else expandedNotes.add(id);
      note.classList.toggle('open');
      return;
    }

    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('.task').dataset.id;
    const task = cache.tasks.find(t => t.id === id);
    const act = btn.dataset.act;
    if (task && task._local) return;
    if (act === 'select') {
      if (selected.has(id)) selected.delete(id); else selected.add(id);
      render();
      return;
    }
    if (act === 'toggle') { if (expanded.has(id)) expanded.delete(id); else expanded.add(id); render(); }
    else if (act === 'edit') openEditor(task);
    else if (act === 'done') setTaskStatus(id, 'done');
    else if (act === 'reopen') setTaskStatus(id, 'open');
    else if (act === 'delete') {
      if (btn.dataset.confirm) { expanded.delete(id); setTaskStatus(id, 'cancelled'); }
      else { btn.dataset.confirm = '1'; btn.textContent = 'Tap again to delete'; }
    }
  });

  // editor
  document.querySelectorAll('input[name="edWhen"]').forEach(r => r.addEventListener('change', showWhenFields));
  let lastStart = '';
  $('#edStart').addEventListener('focus', () => { lastStart = $('#edStart').value; });
  $('#edStart').addEventListener('change', () => {           // moving the start keeps the length
    const len = Math.max(5, minutesBetween('2000-01-01 ' + (lastStart || $('#edStart').value), '2000-01-01 ' + $('#edEnd').value) || 30);
    $('#edEnd').value = addMinutesHM($('#edStart').value, len);
    lastStart = $('#edStart').value;
  });
  $('#editorForm').addEventListener('submit', e => { e.preventDefault(); saveEditor(); });
  $('#edCancel').addEventListener('click', () => ed.close());

  // camera
  $('#camBtn').addEventListener('click', () => { camInput.value = ''; camInput.click(); });
  camInput.addEventListener('change', () => { const f = camInput.files && camInput.files[0]; if (f) onPhotoChosen(f); });
  $('#photoForm').addEventListener('submit', e => { e.preventDefault(); savePhoto(); });
  $('#photoRetake').addEventListener('click', () => { photoDlg.close(); pendingPhoto = null; camInput.value = ''; camInput.click(); });
  $('#photoCancel').addEventListener('click', () => { photoDlg.close(); pendingPhoto = null; });

  // selecting several items
  $('#selBar').addEventListener('click', e => {
    const b = e.target.closest('[data-bulk]');
    if (!b || b.disabled) return;
    const act = b.dataset.bulk;
    if (act === 'cancel') { stopSelecting(); return; }
    if (act === 'done') {
      Array.from(selected).forEach(id => setTaskStatus(id, 'done'));
      toast(selected.size === 1 ? 'Marked done' : selected.size + ' tasks marked done', '');
      stopSelecting();
    } else if (act === 'delete') {
      if (!b.dataset.confirm) { b.dataset.confirm = '1'; b.textContent = 'Delete ' + selected.size + '? Tap again'; return; }
      deleteSelected();
    } else if (act === 'move') {
      const notes = Array.from(selected).filter(id => !/^P-/.test(id));
      if (!notes.length) { toast('Photos have no categories', 'Select notes to move them.', true); return; }
      fillCategoryList();
      $('#moveCat').value = '';
      $('#moveHint').textContent = notes.length + (notes.length === 1 ? ' note' : ' notes') + '. Leave empty to remove the category.';
      if (typeof moveDlg.showModal === 'function') moveDlg.showModal(); else moveDlg.setAttribute('open', '');
    }
  });
  const moveDlg = $('#moveDlg');
  $('#moveCat').addEventListener('input', () => {
    const v = $('#moveCat').value.trim();
    const c = v ? findCategory(v) : null;
    $('#moveHint').textContent = !v ? 'Leave empty to remove the category.' : c ? 'Into "' + c.name + '".' : 'New category "' + niceName(v) + '" will be created.';
  });
  $('#moveCancel').addEventListener('click', () => moveDlg.close());
  $('#moveForm').addEventListener('submit', e => {
    e.preventDefault();
    const cat = $('#moveCat').value.trim();
    if (cat && !findCategory(cat)) applyCategoryLocally({ op: 'create', name: cat, qid: newId() });
    const notes = Array.from(selected).filter(id => !/^P-/.test(id));
    notes.forEach(id => {
      const n = cache.notes.find(x => x.id === id);
      if (n) patchNote(n, { category: cat });
      enqueue({ kind: 'note_update', id: id, fields: { category: cat } });
    });
    recountCategories();
    save(KEYS.cache, cache);
    moveDlg.close();
    toast((notes.length === 1 ? 'Note moved' : notes.length + ' notes moved'), cat ? 'To ' + (findCategory(cat) || { name: niceName(cat) }).name + '.' : 'Category removed.');
    stopSelecting();
  });
  $('#noteDelete').addEventListener('click', () => {
    const b = $('#noteDelete');
    if (!editingNote) return;
    if (!b.dataset.confirm) { b.dataset.confirm = '1'; b.textContent = 'Tap again to delete'; return; }
    cache.notes = cache.notes.filter(n => n.id !== editingNote.id);
    enqueue({ kind: 'note_delete', id: editingNote.id });
    recountCategories();
    save(KEYS.cache, cache);
    noteDlg.close();
    toast('Note deleted', 'The file goes to the Drive bin.');
    render();
  });

  // reminders
  document.querySelectorAll('input[name="edLevel"], input[name="edWhen"]').forEach(r => r.addEventListener('change', showLevelText));
  $('#openReminders').addEventListener('click', () => { dlg.close(); openReminderSetup(); });
  $('#remLevels').addEventListener('change', () => {
    const p = readReminderSetup();
    document.querySelectorAll('#remLevels .rem-level').forEach(fs => { fs.querySelector('.r-text').textContent = ruleText(p[fs.dataset.level]); });
  });
  $('#remCancel').addEventListener('click', () => remDlg.close());
  $('#remForm').addEventListener('submit', e => {
    e.preventDefault();
    const p = readReminderSetup();
    cache.reminderProfiles = p;
    save(KEYS.cache, cache);
    queue = queue.filter(j => j.kind !== 'reminders');
    enqueue({ kind: 'reminders', profiles: p });
    remDlg.close();
    toast('Reminder setup saved', 'Upcoming blocks get the new alerts once it syncs.');
  });

  // notes and categories
  $('#noteCat').addEventListener('input', showCatHint);
  $('#noteForm').addEventListener('submit', e => { e.preventDefault(); saveNote(); });
  $('#noteCancel').addEventListener('click', () => noteDlg.close());
  $('#catClose').addEventListener('click', () => catDlg.close());
  $('#newCatName').addEventListener('input', () => {
    const v = $('#newCatName').value.trim();
    const c = v ? findCategory(v) : null;
    $('#newCatHint').textContent = c ? 'You already have "' + c.name + '". Similar names go there.' : '';
  });
  $('#newCatForm').addEventListener('submit', e => {
    e.preventDefault();
    const name = $('#newCatName').value.trim();
    if (!name) return;
    if (findCategory(name)) { $('#newCatHint').textContent = 'You already have "' + findCategory(name).name + '".'; return; }
    categoryJob('create', { name: name, aliases: $('#newCatAliases').value.trim() });
    $('#newCatName').value = '';
    $('#newCatAliases').value = '';
    renderCategoryManager();
  });
  $('#catRows').addEventListener('click', e => {
    const row = e.target.closest('[data-cat]');
    if (!row) return;
    const id = row.dataset.cat;
    if (e.target.closest('[data-cat-save]')) {
      const name = row.querySelector('.cat-name').value.trim();
      if (!name) return;
      categoryJob('update', { id: id, name: name, aliases: row.querySelector('.cat-aliases').value.trim() });
      renderCategoryManager();
    } else if (e.target.closest('[data-cat-delete]')) {
      const b = e.target.closest('[data-cat-delete]');
      if (!b.dataset.confirm) { b.dataset.confirm = '1'; b.textContent = 'Tap again: notes are kept, without category'; return; }
      categoryJob('delete', { id: id });
      renderCategoryManager();
    }
  });

  // settings
  $('#noteSearch').addEventListener('input', renderNotes);
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#closeSettings').addEventListener('click', () => dlg.close());
  $('#testBtn').addEventListener('click', testConnection);
  $('#settingsForm').addEventListener('submit', e => {
    e.preventDefault();
    settings = formSettings();
    save(KEYS.settings, settings);
    dlg.close();
    render();
    flush();
  });
  $('#syncBtn').addEventListener('click', () => { flush(); });

  document.addEventListener('keydown', e => {
    const typing = /input|textarea|select/i.test((e.target && e.target.tagName) || '');
    if (recording()) {
      if (e.key === 'Escape') { e.preventDefault(); cancelRecording(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finishRecording(); }
      return;
    }
    const anyDialog = dlg.open || ed.open || photoDlg.open || noteDlg.open || catDlg.open || moveDlg.open || remDlg.open;
    if (selecting && e.key === 'Escape' && !anyDialog) { stopSelecting(); return; }
    if (typing || anyDialog || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'r' || e.key === 'R') { e.preventDefault(); openRecorder(); }
    else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); openEditor(null); }
  });

  window.addEventListener('online', () => flush());
  window.addEventListener('offline', updateSyncState);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { render(); flush(); }
  });
  setInterval(() => { if (document.visibilityState === 'visible') flush(); }, 5 * 60 * 1000);

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => { /* app still works without offline cache */ });
  }

  /* ---------------- Start ---------------- */

  applyPending();
  render();
  idb.all('outbox').then(items => { outbox = items || []; render(); flush(); }).catch(() => flush());
  if (new URLSearchParams(location.search).get('record') === '1') openRecorder();

  // Exposed for testing only.
  window.__va = { state: () => ({ settings, cache, queue, failed, outbox }), render, flush };
})();
