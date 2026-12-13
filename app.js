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
  let cache = Object.assign({ tasks: [], notes: [], categories: [], photos: [], pending: [], bin: [], binDays: 3, resources: [],
                              weekly: { on: true, day: 0, time: '18:00' }, workerSeen: '', aiMode: '', syncedAt: '' }, load(KEYS.cache, {}));
  let noteFilter = 'all';                 // 'all', '' (no category) or a category name
  let selecting = null;                   // null, 'tasks' or 'notes': choosing several items at once
  const selected = new Set();
  let queue = load(KEYS.queue, []);        // small text jobs: capture, status, update, add
  let failed = load(KEYS.failed, []);
  let outbox = [];                         // photos and voice recordings, kept in IndexedDB
  let view = 'today';                      // today, week, done (short term), long, notes, review
  let reviewWeek = 0;                      // 0 = this week, -1 = last week ...
  let detailId = null;                     // the task open in the detail view (a film's line-range task)
  let prevView = 'long';
  const expandedPlans = new Set();
  let suppressClick = false;               // a long press already selected the item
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
    if (job.kind === 'bin') return api('bin', { kind: job.item, id: job.id });
    if (job.kind === 'restore') return api('restore', { id: job.id });
    if (job.kind === 'purge') return api(job.id === '*' ? 'empty_bin' : 'purge', { id: job.id });
    if (job.kind === 'split') return api('split', { id: job.id, parts: job.parts });
    if (job.kind === 'log_done') return api('log_done', { clientId: job.qid, fields: job.fields });
    if (job.kind === 'import') return api('import_plan', Object.assign({ clientId: job.qid }, job.plan));
    if (job.kind === 'weekly_set') return api('weekly_set', job.weekly);
    if (job.kind === 'weekly_summary') return api('weekly_summary', { week: job.week });
    if (job.kind === 'res_add') return api('resource', { op: 'add', clientId: job.qid, task_id: job.task_id, name: job.name, note: job.note });
    if (job.kind === 'res_update') return api('resource', { op: 'update', id: job.id, fields: job.fields });
    if (job.kind === 'res_delete') return api('resource', { op: 'delete', id: job.id });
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
    const r = data && data.result;
    if (!r) return;
    if (job.kind === 'split' && r.message) toast(r.title, r.message, true);
    if (job.kind === 'restore' && !r.missing) toast('Restored: ' + r.title, r.parts ? 'With its ' + r.parts + ' parts.' : '');
    if (job.kind === 'log_done' && r.kind === 'completed') toast('Ticked off: ' + r.title, 'It was already on your list.');
    if (job.kind === 'import' && !r.duplicate) toast('Imported into ' + r.title, r.scenes + ' scenes in ' + r.plans + (r.plans === 1 ? ' task' : ' tasks') + ', in Long term.');
    if (job.kind === 'weekly_summary') toast('Weekly summary saved', r.title + ', in Drive under Notes/Weekly reviews.');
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
                bin: data.bin || [], binDays: data.binDays || 3, weekly: data.weekly || cache.weekly, resources: data.resources || [],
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
    ['title', 'details', 'area', 'due_date', 'importance', 'parent_id', 'part_no'].forEach(k => { if (k in f) t[k] = f[k]; });
    if ('horizon' in f) {
      const h = f.horizon === 'long' ? 'long' : 'short';
      if (h !== hz(t)) {                    // unscheduled parts follow their task
        cache.tasks.filter(k => k.parent_id === t.id && k.status === 'open' && !k.block_start && hz(k) === hz(t)).forEach(k => { k.horizon = h; });
      }
      t.horizon = h;
      if (h === 'long' && !f.when) { t.block_start = ''; t.block_end = ''; }
    }
    if (f.when === 'time') { t.block_start = f.block_start; t.block_end = f.block_end; t._finding = false; t.horizon = 'short'; }
    else if (f.when === 'none') { t.block_start = ''; t.block_end = ''; t._finding = false; }
    else if (f.when === 'auto') { t._finding = true; t.horizon = 'short'; }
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
                due_date: '', block_start: '', block_end: '', completed_at: '', importance: 'normal', horizon: 'short',
                parent_id: '', part_no: '', meta: '', _local: true };
    patchTask(t, job.fields);
    if (job.fields.horizon === 'long') t.horizon = 'long';
    return t;
  }

  /* Placeholder parts while a split, a new task with parts or an import is on its way. */
  function localParts(parent, names, start, qid) {
    return names.map((nm, i) => ({ id: 'local-' + qid + '-' + i, created: stamp(new Date()), title: nm || 'Part ' + (start + i + 1),
      details: '', area: parent.area, status: 'open', due_date: parent.due_date || '', block_start: '', block_end: '', completed_at: '',
      importance: parent.importance || 'normal', horizon: hz(parent), parent_id: parent.id, part_no: String(start + i + 1), meta: '', _local: true }));
  }

  /* Everything below a task: its parts, or a film's tasks and their scenes. */
  function descendants(id) {
    const out = [];
    let level = [id];
    for (let d = 0; d < 4 && level.length; d++) {
      const next = cache.tasks.filter(t => level.indexOf(t.parent_id) !== -1 && t.status !== 'binned');
      out.push(...next);
      level = next.map(t => t.id);
    }
    return out;
  }

  function removeTaskLocally(id) {
    const ids = new Set([id]);
    descendants(id).forEach(k => ids.add(k.id));
    const t = cache.tasks.find(x => x.id === id);
    cache.tasks = cache.tasks.filter(x => !ids.has(x.id));
    if (t && t.parent_id) updateParentLocally(t.parent_id);
    return t;
  }

  function updateParentLocally(pid) {
    const p = cache.tasks.find(x => x.id === pid);
    const kids = kidsOf(pid);
    if (!p || !kids.length) return;
    const all = kids.every(k => k.status === 'done');
    if (all && p.status === 'open') { p.status = 'done'; p.completed_at = stamp(new Date()); }
    else if (!all && p.status === 'done') { p.status = 'open'; p.completed_at = ''; }
    else return;
    if (p.parent_id) updateParentLocally(p.parent_id);
  }

  function binLocally(kind, id, title, parts) {
    cache.bin = cache.bin || [];
    if (cache.bin.some(b => b._item === id)) return;
    const now = new Date();
    cache.bin.unshift({ id: 'local-bin-' + id, kind: kind, title: title, deleted_at: stamp(now), parts: parts || 0, _item: id, _local: true,
      expires: stamp(new Date(now.getTime() + (cache.binDays || 3) * 86400000)) });
  }

  function importPlaceholders(job) {
    const out = [];
    const base = { created: stamp(new Date()), details: '', area: job.plan.area || 'personal', status: 'open', due_date: '', block_start: '',
      block_end: '', completed_at: '', importance: 'normal', horizon: 'long', parent_id: '', part_no: '', meta: '', _local: true };
    let project = job.plan.projectId ? cache.tasks.find(t => t.id === job.plan.projectId) : null;
    if (!project) {
      project = Object.assign({}, base, { id: 'local-' + job.qid + '-f', title: job.plan.name, meta: JSON.stringify({ kind: 'film' }) });
      out.push(project);
    }
    const start = kidsOf(project.id).length;
    (job.plan.chunks || []).forEach((c, i) => {
      const p = Object.assign({}, base, { id: 'local-' + job.qid + '-p' + i, title: c.title, horizon: hz(project), parent_id: project.id,
        part_no: String(start + i + 1), meta: JSON.stringify({ kind: 'shoot' }) });
      out.push(p);
      c.scenes.forEach((sc, j) => out.push(Object.assign(localParts(p, [sc.title], j, job.qid + '-p' + i)[0], { details: sc.details, meta: JSON.stringify(sc.meta || {}) })));
    });
    return out;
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
      } else if (j.kind === 'bin') {
        let title = '', parts = 0;
        if (j.item === 'task') { parts = descendants(j.id).length; const t = removeTaskLocally(j.id); title = t ? t.title : j.title; }
        else if (j.item === 'note') { const n = cache.notes.find(x => x.id === j.id); title = n ? n.title : j.title; cache.notes = cache.notes.filter(x => x.id !== j.id); }
        else { const ph = (cache.photos || []).find(x => x.id === j.id); title = ph ? ph.caption || 'Photo' : j.title; cache.photos = (cache.photos || []).filter(x => x.id !== j.id); }
        binLocally(j.item, j.id, title || j.title || 'Item', parts);
      } else if (j.kind === 'restore' || j.kind === 'purge') {
        cache.bin = j.id === '*' ? [] : (cache.bin || []).filter(b => b.id !== j.id);
      } else if (j.kind === 'split') {
        const t = cache.tasks.find(x => x.id === j.id);
        if (t && !cache.tasks.some(x => x.id === 'local-' + j.qid + '-0')) {
          t.block_start = ''; t.block_end = '';
          const names = Array.isArray(j.parts) ? j.parts : new Array(Number(j.parts) || 0).fill('');
          cache.tasks = cache.tasks.concat(localParts(t, names, kidsOf(t.id).length, j.qid));
        }
      } else if (j.kind === 'log_done' && !cache.tasks.some(t => t.id === 'local-' + j.qid)) {
        cache.tasks.push(Object.assign(localTask({ qid: j.qid, fields: { title: j.fields.title, area: j.fields.area, details: j.fields.details } }),
          { status: 'done', completed_at: j.fields.completed_at || stamp(new Date()), logged: true }));
      } else if (j.kind === 'import' && !cache.tasks.some(t => t.id === 'local-' + j.qid + '-p0')) {
        cache.tasks = cache.tasks.concat(importPlaceholders(j));
      } else if (j.kind === 'weekly_set') {
        cache.weekly = j.weekly;
      } else if (j.kind === 'res_add' && !cache.resources.some(r => r.id === 'local-' + j.qid)) {
        cache.resources.push({ id: 'local-' + j.qid, task_id: j.task_id, name: j.name, note: j.note || '', status: 'needed', _local: true });
      } else if (j.kind === 'res_update') {
        const r = cache.resources.find(x => x.id === j.id);
        if (r) Object.assign(r, j.fields);
      } else if (j.kind === 'res_delete') {
        cache.resources = cache.resources.filter(x => x.id !== j.id);
      }
      if (j.kind === 'add' && Number(j.fields.parts) >= 2) {
        const t = cache.tasks.find(x => x.id === 'local-' + j.qid);
        if (t && !kidsOf(t.id).length) cache.tasks = cache.tasks.concat(localParts(t, new Array(Number(j.fields.parts)).fill(''), 0, j.qid));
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
    if (t.parent_id) updateParentLocally(t.parent_id);
    if (status === 'done') descendants(t.id).forEach(k => { if (k.status === 'open') { k.status = 'done'; k.completed_at = t.completed_at; } });
    save(KEYS.cache, cache);
    render();
    queue = queue.filter(j => !(j.kind === 'status' && j.id === id));
    enqueue({ kind: 'status', id: id, status: status, at: t.completed_at });
  }

  /* Everything deleted goes to the bin for a few days first. */
  function binTask(id) {
    const t = cache.tasks.find(x => x.id === id);
    if (!t || t._local) return null;
    const job = { kind: 'bin', item: 'task', id: id, title: t.title };
    binLocally('task', id, t.title, descendants(id).length);
    removeTaskLocally(id);
    queue = queue.filter(j => !(j.kind === 'status' && j.id === id));
    enqueue(job);
    return t;
  }

  function binItem(kind, id) {
    const list = kind === 'note' ? cache.notes : (cache.photos || []);
    const it = list.find(x => x.id === id);
    const title = it ? (kind === 'note' ? it.title : it.caption || 'Photo') : 'Item';
    binLocally(kind, id, title, 0);
    if (kind === 'note') cache.notes = cache.notes.filter(x => x.id !== id);
    else cache.photos = (cache.photos || []).filter(x => x.id !== id);
    recountCategories();
    enqueue({ kind: 'bin', item: kind, id: id, title: title });
  }

  const binText = () => 'In the bin for ' + (cache.binDays || 3) + ' days, then gone.';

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
      else if (r.kind === 'task' && (r.horizon === 'long' || r.parts)) toast((r.horizon === 'long' ? 'Long-term plan: ' : 'Task added: ') + r.title, r.message || '');
      else if (r.kind === 'task') toast('Task added: ' + r.title, (whenTxt || 'Anytime') + '.' + extra);
      else if (r.kind === 'rescheduled') toast('Moved: ' + r.title, whenTxt ? whenTxt + '.' + extra : (r.message || ''));
      else if (r.kind === 'split') toast('Split: ' + r.title, r.parts + ' parts.' + extra);
      else if (r.kind === 'logged') toast('Logged as done: ' + r.title, 'In Short term, Done.');
      else if (r.kind === 'binned') toast('Moved to the bin: ' + r.title, binText());
      else if (r.kind === 'resource') toast('Resource added: ' + r.name, r.task ? 'For ' + r.task + '.' : '');
      else if (r.kind === 'resource_got') toast('Got it: ' + r.name, '');
      else if (r.kind === 'note') toast('Note saved: ' + r.title, (r.category ? 'In ' + r.category + '. ' : '') + (r.tags || []).map(x => '#' + x).join(' '));
      else if (r.kind === 'category') toast('Category: ' + r.title, r.message || '');
      else if (r.kind === 'completed') toast('Marked done: ' + r.title, '');
      else if (r.kind === 'cancelled') toast('Removed: ' + r.title, '');
      else if (r.kind === 'updated') toast('Updated: ' + r.title, r.message || '');
      else if (r.kind === 'unclear') toast('Not sure what you meant', r.title + '. ' + (r.message || ''), true);
      else if (r.kind === 'error') toast('Could not save: ' + r.title, r.message, true);
    });
    if (data.warning) toast('Saved as a plain note', data.warning, true);
  }

  /* ---------------- Rendering ---------------- */

  const hz = t => (t.horizon === 'long' ? 'long' : 'short');
  const kidsOf = id => cache.tasks.filter(t => t.parent_id === id && t.status !== 'binned')
    .sort((a, b) => (Number(a.part_no) || 0) - (Number(b.part_no) || 0));
  const hasKids = t => cache.tasks.some(k => k.parent_id === t.id);
  const parentOf = t => (t.parent_id ? cache.tasks.find(p => p.id === t.parent_id) : null);
  const openTasks = () => cache.tasks.filter(t => t.status === 'open');
  const leaves = () => cache.tasks.filter(t => !hasKids(t));
  const metaOf = t => { try { return t.meta ? JSON.parse(t.meta) : {}; } catch (e) { return {}; } };
  const sortKey = t => t.block_start || ((t.due_date || '9999-12-31') + ' 99:99');
  const byTime = (a, b) => sortKey(a).localeCompare(sortKey(b));
  const dayKey = t => (t.block_start ? t.block_start.slice(0, 10) : t.due_date || '');
  const isLate = t => t.status === 'open' &&
    ((t.due_date && t.due_date < today()) || (t.block_start && t.block_start.slice(0, 10) < today()));
  const addTaskButton = '<p class="add-row"><button class="pill" type="button" data-add-task>Add a task by hand</button></p>';

  /* Short term: single tasks, parts that have a time or left their plan, and short-term plans (as one card). */
  function shortItems() {
    const out = [];
    openTasks().forEach(t => {
      if (hz(t) !== 'short') return;
      if (hasKids(t)) { out.push(t); return; }
      const p = parentOf(t);
      if (p && p.status !== 'binned' && hz(p) === 'short' && !t.block_start && !t._finding) return;   // shown inside its plan
      out.push(t);
    });
    return out;
  }

  /* Resources: a plain checklist of what a task needs. Shown only when the task has some. */
  const resOf = id => (cache.resources || []).filter(r => r.task_id === id);
  const neededOf = id => resOf(id).filter(r => r.status !== 'got').length;
  const isShoot = t => metaOf(t).kind === 'shoot';
  const isScene = t => Boolean(metaOf(t).line);
  const neededText = n => '<span class="needs">' + n + (n === 1 ? ' thing needed' : ' things needed') + '</span>';

  function resBlock(t, withAdd) {
    const list = resOf(t.id);
    if (!list.length && !withAdd) return '';
    const add = withAdd && !t._local && !selecting ? '<button class="add-res" type="button" data-add-res="' + esc(t.id) + '">+ Add resource</button>' : '';
    if (!list.length) return add;
    return '<div class="res-list" aria-label="Resources">' + (withAdd === 'titled' ? '<p class="res-head">Resources</p>' : '') +
      list.map(r => {
        const got = r.status === 'got';
        return '<div class="res' + (got ? ' got' : '') + '" data-res="' + esc(r.id) + '">' +
          '<button class="res-check" type="button" data-res-act="toggle" aria-pressed="' + got + '" aria-label="' + (got ? 'Mark as needed: ' : 'Got it: ') + esc(r.name) + '"' + (r._local ? ' disabled' : '') + '><span></span></button>' +
          '<button class="res-text" type="button" data-res-act="edit"' + (r._local ? ' disabled' : '') + '><span>' + esc(r.name) + '</span>' +
            (r.note ? '<small>' + esc(r.note) + '</small>' : '') + '</button></div>';
      }).join('') + add + '</div>';
  }

  /* A scene from a shooting plan: line, conditions, location, description, and its resources. */
  function sceneRow(t) {
    const m = metaOf(t);
    const done = t.status === 'done';
    const sel = selecting === 'tasks' && !t._local;
    const isOpen = expanded.has(t.id) && !t._local && !selecting;
    const extra = Array.isArray(m.extra) ? m.extra : [];
    let actions = '';
    if (isOpen) {
      actions = '<div class="row-actions">' +
        '<button class="pill" type="button" data-act="edit">Edit</button>' +
        (done ? '' : hz(t) === 'long' ? '<button class="pill" type="button" data-act="to-short">Move to short term</button>'
          : '<button class="pill" type="button" data-act="to-long">Move to long term</button>') +
        '<button class="pill danger" type="button" data-act="delete">Remove scene</button></div>';
    }
    const moved = parentOf(t) && hz(t) !== hz(parentOf(t)) && !done;
    return '<div class="task scene ' + esc(t.area) + (done ? ' done' : '') + (sel && selected.has(t.id) ? ' selected' : '') + '" data-id="' + esc(t.id) + '">' +
      (t._local ? '<span class="check" aria-hidden="true"></span>'
        : sel ? '<button class="sel" type="button" data-act="select" aria-pressed="' + selected.has(t.id) + '" aria-label="Select line ' + esc(m.line) + '"><span></span></button>'
        : '<button class="check" type="button" data-act="' + (done ? 'reopen' : 'done') + '" aria-label="' + (done ? 'Not shot yet: ' : 'Shot: ') + 'line ' + esc(m.line) + '"><span></span></button>') +
      '<div class="scene-body">' +
        '<button class="title" type="button" data-act="' + (sel ? 'select' : 'toggle') + '" aria-expanded="' + isOpen + '">Line ' + esc(m.line) + '</button>' +
        (m.conditions ? '<p class="kv"><span>Conditions</span> ' + esc(m.conditions) + '</p>' : '') +
        (m.location ? '<p class="kv"><span>Location</span> ' + esc(m.location) + '</p>' : '') +
        (m.description ? '<p class="desc">' + esc(m.description) + '</p>' : '') +
        (extra.length ? '<p class="kv extra">' + extra.map(esc).join('<br>') + '</p>' : '') +
        (t.block_start ? '<p class="kv"><span>Time</span> ' + esc(relDay(t.block_start)) + ' ' + esc(hm(t.block_start)) + '</p>' : '') +
        (moved ? '<p class="kv"><span class="hz">In ' + (hz(t) === 'short' ? 'short' : 'long') + ' term</span></p>' : '') +
        resBlock(t, true) + actions +
      '</div></div>';
  }

  function partLabel(t) {
    const p = parentOf(t);
    return p ? 'Part ' + esc(t.part_no || '') + ' of ' + esc(p.title) : '';
  }

  function taskRow(t, opts) {
    opts = opts || {};
    if (opts.inPlan && isScene(t)) return sceneRow(t);
    const done = t.status === 'done';
    const isPart = Boolean(t.parent_id);
    const group = hasKids(t);            // a film's line-range task: opens its own page
    const time = t._finding ? '<small>finding a slot</small>'
      : t.block_start ? esc(hm(t.block_start)) + '<small>' + esc(opts.inPlan ? relDay(t.block_start) : hm(t.block_end)) + '</small>'
      : group ? '<small>' + (done ? 'done' : 'no date') + '</small>'
      : opts.inPlan ? '<small>Part</small>' + esc(t.part_no || '')
      : done && opts.doneList ? esc(hm(t.completed_at)) + '<small>done</small>'
      : '<small>' + (t.due_date ? 'due' : 'no time') + '</small>';
    const meta = [];
    if (t._local) meta.push('Saving');
    if (group) {
      const k = kidsOf(t.id), kd = k.filter(x => x.status === 'done').length;
      if (!opts.inPlan && parentOf(t)) meta.push(esc(parentOf(t).title));
      meta.push(kd ? kd + ' of ' + k.length + (isShoot(t) ? ' scenes shot' : ' done') : k.length + (isShoot(t) ? (k.length === 1 ? ' scene' : ' scenes') : ' parts'));
    } else if (isPart && !opts.inPlan) meta.push(partLabel(t));
    const need = done ? 0 : neededOf(t.id);
    if (need) meta.push(neededText(need));
    const plan = opts.inPlan ? parentOf(t) : null;
    if (plan && !done && hz(t) !== hz(plan)) meta.push('<span class="hz">' + (hz(t) === 'short' ? 'In short term' : 'In long term') + '</span>');
    if (t.logged) meta.push('<span class="tag-unplanned">Unplanned</span>');
    if (opts.showDay && t.block_start) meta.push(esc(relDay(t.block_start)));
    if (t.due_date && !(opts.inPlan && parentOf(t) && parentOf(t).due_date === t.due_date)) {
      const late = !done && t.due_date < today();
      meta.push('<span class="' + (late ? 'due-late' : '') + '">Due ' + esc(relDayLower(t.due_date)) + '</span>');
    }
    if (done && t.completed_at && !opts.doneList) meta.push('Done ' + esc(relDayLower(t.completed_at)) + ' ' + esc(hm(t.completed_at)));
    if (done && opts.doneList) meta.push(t.area === 'work' ? 'Work' : 'Personal');
    if (!done && (t.importance === 'important' || t.importance === 'event')) meta.unshift('<span class="lvl lvl-' + t.importance + '">' + levelName(t.importance) + '</span>');
    if (!done && t.importance === 'quiet' && t.block_start) meta.push('no alerts');
    const scene = metaOf(t).line ? (metaOf(t).description || '') : '';
    const isOpen = expanded.has(t.id) && !t._local && !selecting && !group;
    const sel = selecting === 'tasks' && !t._local;
    let actions = '';
    if (isOpen) {
      const acts = ['<button class="pill" type="button" data-act="edit">Edit</button>',
        '<button class="pill" type="button" data-act="' + (done ? 'reopen' : 'done') + '">' + (done ? 'Reopen' : 'Mark done') + '</button>'];
      if (!done && !isPart) acts.push('<button class="pill" type="button" data-act="split">Split into parts</button>');
      if (!done) acts.push(hz(t) === 'long'
        ? '<button class="pill" type="button" data-act="to-short">Move to short term</button>'
        : '<button class="pill" type="button" data-act="to-long">Move to long term</button>');
      acts.push('<button class="pill danger" type="button" data-act="delete">' + (isPart ? 'Remove part' : 'Delete task') + '</button>');
      actions = '<div class="more">' +
        (t.details ? '<p>' + esc(t.details) + '</p>' : '') +
        resBlock(t, true) +
        '<p class="meta">' + (t.area === 'work' ? 'Work' : 'Personal') + ', ' + (hz(t) === 'long' ? 'long term' : 'short term') +
          ', added ' + esc(relDayLower(t.created)) + ' ' + esc(hm(t.created)) + '</p>' +
        '<div class="row-actions">' + acts.join('') + '</div></div>';
    }
    return '<div class="task ' + esc(t.area) + (done ? ' done' : '') + (isPart ? ' part' : '') + (sel && selected.has(t.id) ? ' selected' : '') + '" data-id="' + esc(t.id) + '">' +
      '<div class="time">' + time + '</div>' +
      '<div class="body">' +
        '<button class="title' + (group ? ' opens' : '') + '" type="button" data-act="' + (sel ? 'select' : group ? 'open' : 'toggle') + '"' +
          (group ? '' : ' aria-expanded="' + isOpen + '"') + '>' + esc(t.title) + '</button>' +
        (scene && !isOpen ? '<p class="scene">' + esc(scene) + '</p>' : '') +
        (meta.length ? '<p class="meta">' + meta.join(', ') + '</p>' : '') +
        actions +
      '</div>' +
      (t._local ? '<span class="check" aria-hidden="true"></span>'
        : sel ? '<button class="sel" type="button" data-act="select" aria-pressed="' + selected.has(t.id) + '" aria-label="Select ' + esc(t.title) + '"><span></span></button>'
        : '<button class="check" type="button" data-act="' + (done ? 'reopen' : 'done') + '" aria-label="' +
          (done ? 'Reopen ' : 'Mark done: ') + esc(t.title) + '"><span></span></button>') +
    '</div>';
  }

  /* A task with parts: one card with progress, opens into its parts. */
  function planCard(p, opts) {
    opts = opts || {};
    const kids = kidsOf(p.id);
    const nDone = kids.filter(k => k.status === 'done').length;
    const pct = kids.length ? Math.round(nDone / kids.length * 100) : 0;
    const done = p.status === 'done';
    const isOpen = expandedPlans.has(p.id) || opts.open;
    const sel = selecting === 'tasks' && !p._local;
    const scheduled = kids.filter(k => k.status === 'open' && k.block_start).sort(byTime)[0];
    const away = kids.filter(k => k.status === 'open' && hz(k) !== hz(p)).length;
    const nested = kids.some(k => hasKids(k));
    const meta = [nDone + ' of ' + kids.length + (nested ? ' tasks done' : ' done')];
    if (p._local) meta.unshift('Saving');
    const need = done ? 0 : neededOf(p.id);
    if (need) meta.push(neededText(need));
    if (p.due_date) meta.push('<span class="' + (isLate(p) ? 'due-late' : '') + '">Due ' + esc(relDayLower(p.due_date)) + '</span>');
    if (scheduled) meta.push('next: ' + esc(relDay(scheduled.block_start)) + ' ' + esc(hm(scheduled.block_start)));
    if (away) meta.push(away + ' in ' + (hz(p) === 'long' ? 'short term' : 'long term'));
    let body = '';
    if (isOpen) {
      const acts = [];
      if (!done && kids.length < 10 && !metaOf(p).kind) acts.push('<button class="pill" type="button" data-act="add-parts">Add parts</button>');
      if (metaOf(p).kind === 'film' && !done) acts.push('<button class="pill" type="button" data-act="import-more">Add lines</button>');
      if (!done) acts.push('<button class="pill" type="button" data-add-res="' + esc(p.id) + '">Add resource</button>');
      acts.push('<button class="pill" type="button" data-act="edit">Edit</button>');
      if (!done) acts.push(hz(p) === 'long'
        ? '<button class="pill" type="button" data-act="to-short">Move to short term</button>'
        : '<button class="pill" type="button" data-act="to-long">Move to long term</button>');
      acts.push(done ? '<button class="pill" type="button" data-act="reopen">Reopen</button>'
        : '<button class="pill" type="button" data-act="done">Mark all done</button>');
      acts.push('<button class="pill danger" type="button" data-act="delete">Delete plan</button>');
      body = '<div class="plan-parts">' + kids.map(k => taskRow(k, { inPlan: true })).join('') + '</div>' +
        (resOf(p.id).length ? '<div class="plan-res">' + resBlock(p, false) + '</div>' : '') +
        (selecting ? '' : (p.details ? '<p class="plan-details">' + esc(p.details) + '</p>' : '') +
          '<div class="row-actions plan-actions">' + acts.join('') + '</div>');
    }
    return '<div class="plan ' + esc(p.area) + (done ? ' done' : '') + (sel && selected.has(p.id) ? ' selected' : '') + (isOpen ? ' open' : '') + '" data-id="' + esc(p.id) + '">' +
      '<div class="plan-top">' +
        '<button class="plan-head" type="button" data-act="' + (sel ? 'select' : 'toggle-plan') + '" aria-expanded="' + isOpen + '">' +
          '<span class="plan-title">' + esc(p.title) + '</span>' +
          '<span class="plan-meta">' + meta.join(', ') + '</span>' +
          '<span class="progress" aria-hidden="true"><i style="width:' + pct + '%"></i></span>' +
        '</button>' +
        (sel ? '<button class="sel" type="button" data-act="select" aria-pressed="' + selected.has(p.id) + '" aria-label="Select ' + esc(p.title) + '"><span></span></button>' : '') +
      '</div>' + body + '</div>';
  }

  const itemRow = (t, opts) => (hasKids(t) && !t.parent_id ? planCard(t, opts) : taskRow(t, opts));

  function group(title, tasks, opts, cls) {
    if (!tasks.length) return '';
    return '<div class="group ' + (cls || '') + '"><h2>' + esc(title) + '</h2>' + tasks.map(t => itemRow(t, opts)).join('') + '</div>';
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

  function binCount() { return (cache.bin || []).length; }

  function selectBar(kind) {
    const bin = '<button class="text-btn" type="button" data-open-bin>Bin' + (binCount() ? ' (' + binCount() + ')' : '') + '</button>';
    if (selecting === kind) return '<div class="list-tools"><span class="sel-hint">Tap items to select them</span></div>';
    return '<div class="list-tools"><span class="lp-hint">Long-press to select</span>' +
      '<button class="text-btn" type="button" data-select-mode="' + kind + '">Select</button>' + bin + '</div>';
  }

  function shortNav() {
    const b = (v, label) => '<button type="button" class="subtab" data-view="' + v + '" aria-pressed="' + (view === v) + '">' + label + '</button>';
    return '<div class="subtabs" role="group" aria-label="Short term">' + b('today', 'Today') + b('week', 'Week') + b('done', 'Done') + '</div>';
  }

  function renderActionBar() {
    const bar = $('#selBar');
    document.body.classList.toggle('selecting', Boolean(selecting));
    if (!selecting) { bar.hidden = true; return; }
    const n = selected.size;
    const dis = n ? '' : ' disabled';
    bar.hidden = false;
    bar.innerHTML = '<span class="sel-count">' + n + ' selected</span>' +
      (selecting === 'tasks'
        ? '<button class="pill" type="button" data-bulk="done"' + dis + '>Mark done</button>' +
          '<button class="pill" type="button" data-bulk="horizon"' + dis + '>' + (view === 'long' ? 'To short term' : 'To long term') + '</button>'
        : '<button class="pill" type="button" data-bulk="move"' + dis + '>Move to…</button>') +
      '<button class="pill danger" type="button" data-bulk="delete"' + dis + '>Delete</button>' +
      '<button class="text-btn" type="button" data-bulk="cancel">Done</button>';
  }

  function startSelecting(kind, first) {
    selecting = kind;
    selected.clear();
    if (first) selected.add(first);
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
      ids.forEach(id => binTask(id));
      toast(ids.length === 1 ? 'Moved to the bin' : ids.length + ' tasks moved to the bin', binText() + ' Calendar blocks are removed.');
    } else {
      ids.forEach(id => binItem(/^P-/.test(id) ? 'photo' : 'note', id));
      save(KEYS.cache, cache);
      toast(ids.length === 1 ? 'Moved to the bin' : ids.length + ' items moved to the bin', binText());
    }
    save(KEYS.cache, cache);
    stopSelecting();
  }

  function renderToday() {
    const t0 = today();
    const items = shortItems();
    const late = items.filter(isLate).sort(byTime);
    const lateIds = new Set(late.map(t => t.id));
    const list = items.filter(t => !lateIds.has(t.id) && dayKey(t) === t0).sort(byTime);
    const done = leaves().filter(t => t.status === 'done' && String(t.completed_at).slice(0, 10) === t0)
      .sort((a, b) => String(a.completed_at).localeCompare(String(b.completed_at)));
    const anytime = items.filter(t => !dayKey(t) && !t._finding);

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
    html += group('Done today', done);
    html += group('Anytime (no time limit)', anytime);
    if (configured() && !late.length && !list.length && !done.length && !anytime.length && !(cache.pending || []).length) {
      html += '<div class="empty"><strong>Nothing planned today</strong>Tap the red button and say what you need to do, ' +
        'for example: "Send the supplier report to Maria by Friday."</div>';
    }
    $('#view-today').innerHTML = shortNav() + selectBar('tasks') + html + (selecting ? '' : addTaskButton);
  }

  function renderWeek() {
    const t0 = today();
    const open = shortItems().filter(t => !isLate(t));
    const days = [];
    for (let i = 0; i < 7; i++) days.push(addDays(t0, i));
    const end = addDays(t0, 7);
    let html = '';
    days.forEach(d => {
      const items = open.filter(t => dayKey(t) === d).sort(byTime);
      const label = d === t0 ? 'Today' : d === addDays(t0, 1) ? 'Tomorrow' : longDay(d);
      html += group(label, items);
    });
    const later = open.filter(t => { const k = dayKey(t); return k && k >= end; }).sort(byTime);
    const backlog = open.filter(t => !dayKey(t));
    html += group('Later', later, { showDay: true });
    html += group('Anytime (no time limit)', backlog);
    const count = open.filter(t => { const k = dayKey(t); return k && k < end; }).length;
    $('#dayTitle').textContent = 'Next 7 days';
    $('#daySub').textContent = count ? count + (count === 1 ? ' task planned' : ' tasks planned') : 'Nothing planned';
    if (!html) html = '<div class="empty"><strong>A clear week</strong>New tasks you record will land here in free time slots.</div>';
    $('#view-week').innerHTML = shortNav() + selectBar('tasks') + html + (selecting ? '' : addTaskButton);
  }

  function renderDone() {
    const since = addDays(today(), -30);
    const done = leaves().filter(t => t.status === 'done' && String(t.completed_at).slice(0, 10) >= since)
      .sort((a, b) => String(b.completed_at).localeCompare(String(a.completed_at)));
    const days = [];
    done.forEach(t => { const d = String(t.completed_at).slice(0, 10); if (days.indexOf(d) === -1) days.push(d); });
    const week = done.filter(t => String(t.completed_at).slice(0, 10) >= weekStart(0)).length;
    $('#dayTitle').textContent = 'Done';
    $('#daySub').textContent = week + (week === 1 ? ' task' : ' tasks') + ' finished this week';
    let html = '<p class="add-row first"><button class="pill" type="button" data-log-done>Log a done task</button></p>';
    days.forEach(d => {
      const label = d === today() ? 'Today' : d === addDays(today(), -1) ? 'Yesterday' : longDay(d);
      html += group(label, done.filter(t => String(t.completed_at).slice(0, 10) === d), { doneList: true });
    });
    if (!done.length) html += '<div class="empty"><strong>Nothing finished in the last 30 days</strong>Tick tasks off, or log something you did: say "I just finished…" or use the button above.</div>';
    $('#view-done').innerHTML = shortNav() + selectBar('tasks') + html;
  }

  function renderLong() {
    const open = openTasks().filter(t => hz(t) === 'long');
    const isTopPlan = t => { const p = parentOf(t); return hasKids(t) && !(p && p.status !== 'binned' && hz(p) === 'long'); };
    const plans = open.filter(isTopPlan).sort((a, b) => String(a.due_date || '9999').localeCompare(String(b.due_date || '9999')) || String(a.created).localeCompare(String(b.created)));
    const singles = open.filter(t => {
      if (isTopPlan(t)) return false;
      const p = parentOf(t);
      return !(p && p.status !== 'binned' && hz(p) === 'long');
    }).sort(byTime);
    const finished = cache.tasks.filter(t => t.status === 'done' && hz(t) === 'long' && !t.parent_id && hasKids(t))
      .sort((a, b) => String(b.completed_at).localeCompare(String(a.completed_at)));
    $('#dayTitle').textContent = 'Long term';
    $('#daySub').textContent = plans.length || singles.length
      ? plans.length + (plans.length === 1 ? ' plan' : ' plans') + ', ' + singles.length + (singles.length === 1 ? ' task' : ' tasks')
      : 'Goals and projects without a date';
    let html = selectBar('tasks') +
      (selecting ? '' : '<div class="long-tools"><button class="pill" type="button" data-add-long>Add a long-term plan</button>' +
        '<button class="pill" type="button" data-import>Import a shooting plan</button></div>');
    html += group('Plans', plans);
    html += group('Tasks', singles);
    if (finished.length) html += group('Finished plans', finished);
    if (!plans.length && !singles.length && !finished.length) {
      html += '<div class="empty"><strong>No long-term plans yet</strong>Say "Long-term plan: read Atomic Habits, split into 10 parts", ' +
        'add one by hand, or import a shooting plan. Move single parts to short term when you want to do them.</div>';
    }
    $('#view-long').innerHTML = html;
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
    const ts = leaves().filter(t => t.area === area && t.status !== 'cancelled' && t.status !== 'binned' && !t._local);
    const done = ts.filter(t => t.status === 'done' && inW(t.completed_at));
    return {
      added: ts.filter(t => inW(t.created) && !t.logged).length,
      planned: ts.filter(t => inW(t.block_start || t.due_date)).length,
      done: done.length,
      unplanned: done.filter(t => t.logged).length,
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
        '<td>' + s.planned + '</td><td>' + s.done + '</td><td>' + s.unplanned + '</td><td>' + s.onTime + '</td></tr>';
    };
    return '<div class="group"><h2>' + esc(title) + '</h2><table class="review-table"><thead><tr>' +
      '<th>Area</th><th>Planned</th><th>Done</th><th>Unplanned</th><th>On time</th></tr></thead><tbody>' +
      row('work') + row('personal') + '</tbody></table></div>';
  }

  const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const fullName = t => { const p = parentOf(t); return (p ? p.title + ' · ' : '') + t.title; };

  function miniList(tasks, max, line) {
    if (!tasks.length) return '<p class="review-note">None.</p>';
    return '<ul class="mini">' + tasks.slice(0, max).map(line).join('') + '</ul>' +
      (tasks.length > max ? '<p class="review-note">and ' + (tasks.length - max) + ' more</p>' : '');
  }

  function renderReview() {
    const s = weekStart(reviewWeek), e = addDays(s, 7);
    const isThis = reviewWeek === 0;
    const inW = (x, a, b) => { const d = String(x || '').slice(0, 10); return d && d >= a && d < b; };
    const done = leaves().filter(t => t.status === 'done' && inW(t.completed_at, s, e))
      .sort((a, b) => String(a.completed_at).localeCompare(String(b.completed_at)));
    const unplanned = done.filter(t => t.logged).length;
    const work = done.filter(t => t.area === 'work').length;
    const plans = cache.tasks.filter(t => hz(t) === 'long' && !t.parent_id && hasKids(t) && t.status === 'open');
    const open = leaves().filter(t => t.status === 'open');
    const late = open.filter(isLate).sort(byTime);
    const rest = isThis ? open.filter(t => !isLate(t) && inW(dayKey(t), today(), e)).sort(byTime) : [];
    const nextW = open.filter(t => inW(dayKey(t), e, addDays(e, 7))).sort(byTime);
    const w = cache.weekly || { on: true, day: 0, time: '18:00' };

    $('#dayTitle').textContent = 'Weekly review';
    $('#daySub').textContent = shortDay(s) + ' to ' + shortDay(addDays(s, 6));

    let html = '<div class="week-nav">' +
      '<button class="pill" type="button" data-week="-1" aria-label="Previous week">‹ Earlier</button>' +
      '<span>' + (isThis ? 'This week' : reviewWeek === -1 ? 'Last week' : (-reviewWeek) + ' weeks ago') + '</span>' +
      '<button class="pill" type="button" data-week="1"' + (isThis ? ' disabled' : '') + ' aria-label="Next week">Later ›</button></div>';

    html += '<div class="group"><h2>Finished</h2>' +
      '<p class="big-number">' + done.length + (done.length === 1 ? ' task' : ' tasks') + '</p>' +
      '<p class="review-note">' + (done.length - unplanned) + ' planned, ' + unplanned + ' unplanned. ' + work + ' work, ' + (done.length - work) + ' personal.</p>' +
      miniList(done.slice().reverse(), 12, t => '<li><span class="dot ' + esc(t.area) + '"></span>' + esc(fullName(t)) +
        (t.logged ? ' <span class="tag-unplanned">Unplanned</span>' : '') + '<small>' + esc(shortDay(t.completed_at)) + '</small></li>') + '</div>';

    html += '<div class="group"><h2>Long-term plans</h2>' + (plans.length ? plans.map(p => {
      const kids = kidsOf(p.id);
      const kd = kids.filter(k => k.status === 'done');
      const wk = kd.filter(k => inW(k.completed_at, s, e)).length;
      return '<div class="plan-progress"><div><b>' + esc(p.title) + '</b><small>' + kd.length + ' of ' + kids.length + ' parts done' +
        (wk ? ', ' + wk + ' this week' : '') + '</small></div>' +
        '<span class="progress"><i style="width:' + (kids.length ? Math.round(kd.length / kids.length * 100) : 0) + '%"></i></span></div>';
    }).join('') : '<p class="review-note">No long-term plans yet.</p>') + '</div>';

    html += '<div class="group late"><h2>Overdue (' + late.length + ')</h2>' +
      miniList(late, 8, t => '<li><span class="dot ' + esc(t.area) + '"></span>' + esc(fullName(t)) + '<small>' + esc(t.due_date ? 'due ' + shortDay(t.due_date) : shortDay(t.block_start)) + '</small></li>') + '</div>';
    if (isThis) {
      html += '<div class="group"><h2>Rest of this week (' + rest.length + ')</h2>' +
        miniList(rest, 8, t => '<li><span class="dot ' + esc(t.area) + '"></span>' + esc(fullName(t)) + '<small>' + esc(relDay(dayKey(t))) + (t.block_start ? ' ' + esc(hm(t.block_start)) : '') + '</small></li>') + '</div>';
    }
    html += '<div class="group"><h2>' + (isThis ? 'Next week' : 'The week after') + ' (' + nextW.length + ')</h2>' +
      miniList(nextW, 8, t => '<li><span class="dot ' + esc(t.area) + '"></span>' + esc(fullName(t)) + '<small>' + esc(shortDay(dayKey(t))) + (t.block_start ? ' ' + esc(hm(t.block_start)) : '') + '</small></li>') + '</div>';

    html += '<div class="group"><h2>Summary note</h2><p class="review-note">' +
      (w.on ? 'Reminder: every ' + DAY_NAMES[w.day] + ' at ' + esc(w.time) + '. A summary is saved to Drive after that.' : 'The weekly reminder is off.') +
      ' Change it in Settings, Reminder setup.</p>' +
      '<p class="add-row first"><button class="pill" type="button" data-save-summary>Save this week\'s summary to Drive</button></p></div>';

    html += statsTable(isThis ? 'This week by area' : 'That week by area', reviewWeek);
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

  /* A film's line-range task on its own page: notes, resources, then the scenes with their details. */
  const VIEW_NAMES = { today: 'Today', week: 'Week', done: 'Done', long: 'Long term', notes: 'Notes', review: 'Review' };
  function renderTaskDetail() {
    const t = cache.tasks.find(x => x.id === detailId);
    if (!t || t.status === 'binned') return false;
    const p = parentOf(t);
    const kids = kidsOf(t.id);
    const kd = kids.filter(k => k.status === 'done').length;
    const done = t.status === 'done';
    const scenes = kids.length && kids.every(isScene);
    $('#dayTitle').textContent = t.title;
    $('#daySub').textContent = [p ? p.title : '',
      t.block_start ? relDay(t.block_start) + ', ' + hm(t.block_start) + '–' + hm(t.block_end) : hz(t) === 'long' ? 'Long term, no date yet' : 'Short term, no time yet']
      .filter(Boolean).join(', ');
    const acts = ['<button class="pill" type="button" data-act="edit">Edit</button>'];
    if (!done) acts.push(hz(t) === 'long'
      ? '<button class="pill" type="button" data-act="to-short">Give it a date</button>'
      : '<button class="pill" type="button" data-act="to-long">Move to long term</button>');
    acts.push(done ? '<button class="pill" type="button" data-act="reopen">Reopen</button>'
      : '<button class="pill" type="button" data-act="done">Mark all done</button>');
    acts.push('<button class="pill" type="button" data-add-res="' + esc(t.id) + '">Add resource</button>');
    acts.push('<button class="pill danger" type="button" data-act="delete">Delete</button>');
    const html = '<button class="back" type="button" data-back>‹ ' + esc(p && prevView === 'long' ? p.title : VIEW_NAMES[prevView] || 'Back') + '</button>' +
      '<div class="detail" data-id="' + esc(t.id) + '">' +
        (selecting ? '' : '<div class="row-actions detail-actions">' + acts.join('') + '</div>') +
        '<div class="group"><h2>Notes</h2>' + (t.details ? '<p class="detail-notes">' + esc(t.details) + '</p>'
          : '<p class="detail-notes empty-notes">Your own notes for this part. Add them with Edit.</p>') + '</div>' +
        (resOf(t.id).length ? '<div class="group"><h2>Resources</h2>' + resBlock(t, false) + '</div>' : '') +
        '<div class="group"><h2>' + (scenes ? 'Scenes, ' + kd + ' of ' + kids.length + ' shot' : 'Parts, ' + kd + ' of ' + kids.length + ' done') + '</h2>' +
          kids.map(k => (isScene(k) ? sceneRow(k) : taskRow(k, { inPlan: true }))).join('') + '</div>' +
      '</div>';
    $('#view-task').innerHTML = html;
    return true;
  }

  function openDetail(id) {
    if (view !== 'task') prevView = view;
    detailId = id;
    view = 'task';
    expanded.clear();
    render();
    window.scrollTo(0, 0);
  }

  function render() {
    if (view === 'task' && !cache.tasks.some(t => t.id === detailId && t.status !== 'binned')) view = prevView;
    document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== 'view-' + view; });
    const tabOf = v => (v === 'week' || v === 'done' ? 'today' : v === 'task' ? tabOf(prevView) : v);
    document.querySelectorAll('.tab').forEach(b => {
      if (b.dataset.view === tabOf(view)) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    if (view === 'today') renderToday();
    else if (view === 'week') renderWeek();
    else if (view === 'done') renderDone();
    else if (view === 'long') renderLong();
    else if (view === 'task') renderTaskDetail();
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

  let editingPlan = false;       // the task being edited has parts: no time block of its own

  function showWhenFields() {
    const long = radio('edHorizon') === 'long';
    const parts = !editing && Number($('#edParts').value) >= 2;
    const noBlock = long || parts || editingPlan;
    $('#edWhenSet').hidden = noBlock;
    $('#edLevelSet').hidden = noBlock;
    $('#edLevelText').hidden = noBlock;
    const w = radio('edWhen');
    $('#edTimeFields').hidden = noBlock || w !== 'time';
    $('#edAutoFields').hidden = noBlock || w !== 'auto';
    const info = $('#edPlanInfo');
    info.hidden = !noBlock;
    info.textContent = editingPlan ? 'This task has ' + kidsOf(editing.id).length + ' parts. Give the parts a time instead.'
      : parts ? 'The parts start without a time. Give them a time or move them to short term one by one.'
      : long ? 'Long-term tasks have no time block. Move them, or their parts, to short term when you want to do them.' : '';
  }

  let fromNote = null;           // note being turned into a task

  function showLevelText() {
    const l = radio('edLevel') || 'normal';
    $('#edLevelText').textContent = ruleText(profiles()[l]) + (radio('edWhen') === 'none' ? ' Only for tasks with a time block.' : '');
  }

  function openEditor(task, prefill) {
    editing = task || null;
    prefill = prefill || null;
    fromNote = prefill && prefill.noteId ? prefill.noteId : null;
    editingPlan = Boolean(task && hasKids(task) && !isShoot(task));
    const has = task && task.block_start;
    const nh = nextHalfHour();
    $('#edHeading').textContent = prefill && prefill.moveShort ? 'Move to short term'
      : task ? (editingPlan ? 'Edit plan' : task.parent_id ? 'Edit part' : 'Edit task')
      : fromNote ? 'Make it a task' : prefill && prefill.horizon === 'long' ? 'New long-term plan' : 'New task';
    setRadio('edHorizon', prefill && prefill.moveShort ? 'short' : task ? hz(task) : prefill && prefill.horizon ? prefill.horizon : view === 'long' ? 'long' : 'short');
    $('#edParts').value = '0';
    $('#edPartsRow').hidden = Boolean(task);
    $('#edTitle').value = task ? task.title : prefill ? prefill.title : '';
    $('#edDetails').value = task ? task.details : prefill ? prefill.details : '';
    setRadio('edArea', task ? task.area : prefill ? prefill.area : 'personal');
    setRadio('edWhen', prefill && prefill.moveShort ? 'auto' : task ? (has ? 'time' : 'none') : prefill && prefill.noteId ? 'auto' : 'time');
    $('#edDate').value = has ? task.block_start.slice(0, 10) : nh.date;
    $('#edStart').value = has ? hm(task.block_start) : nh.time;
    $('#edEnd').value = has ? hm(task.block_end) : addMinutesHM(nh.time, 30);
    const len = has ? minutesBetween(task.block_start, task.block_end) : 30;
    $('#edDuration').value = ['15', '30', '45', '60', '90', '120'].indexOf(String(len)) !== -1 ? String(len) : '30';
    $('#edDue').value = task ? task.due_date : '';
    $('#edError').textContent = '';
    setRadio('edLevel', task ? (task.importance || 'normal') : 'normal');
    showLevelText();
    edOriginal = { when: task ? (has ? 'time' : 'none') : radio('edWhen'), date: $('#edDate').value, start: $('#edStart').value, end: $('#edEnd').value,
                   level: radio('edLevel'), horizon: task ? hz(task) : '' };
    showWhenFields();
    if (typeof ed.showModal === 'function') ed.showModal(); else ed.setAttribute('open', '');
    if (!task) $('#edTitle').focus();
  }

  function saveEditor() {
    const err = $('#edError');
    const title = $('#edTitle').value.trim();
    if (!title) { err.textContent = 'Give the task a title.'; $('#edTitle').focus(); return; }
    const fields = { title: title, details: $('#edDetails').value.trim(), area: radio('edArea') || 'personal', due_date: $('#edDue').value || '' };
    const horizon = radio('edHorizon') || 'short';
    if (!editing || horizon !== edOriginal.horizon) fields.horizon = horizon;
    const parts = !editing ? Number($('#edParts').value) || 0 : 0;
    if (parts >= 2) fields.parts = parts;
    if (!editingPlan && horizon === 'short' && parts < 2 && (!editing || radio('edLevel') !== edOriginal.level)) fields.importance = radio('edLevel') || 'normal';
    const when = editingPlan ? '' : horizon === 'long' || parts >= 2 ? 'none' : radio('edWhen');
    if (!when) {
      /* a plan: no time block of its own */
    } else if (when === 'none' && horizon === 'long' && editing) {
      /* moving to long term removes the block on the backend */
    } else if (when === 'time') {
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

    if (!editing && when === 'none' && horizon === 'long') fields.when = 'none';
    if (editing) {
      const t = cache.tasks.find(x => x.id === editing.id);
      if (t) patchTask(t, fields);
      enqueue({ kind: 'update', id: editing.id, fields: fields });
      if (fields.horizon && fields.horizon !== edOriginal.horizon) {
        toast('Moved to ' + (fields.horizon === 'long' ? 'long term' : 'short term'), title);
      }
    } else {
      const job = { kind: 'add', fields: fields, qid: newId() };
      cache.tasks.push(localTask(job));
      if (parts >= 2) cache.tasks = cache.tasks.concat(localParts(cache.tasks[cache.tasks.length - 1], new Array(parts).fill(''), 0, job.qid));
      enqueue(job);
      if (fromNote) {                 // the note became a task: the note goes to the bin
        binItem('note', fromNote);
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
    const w = cache.weekly || { on: true, day: 0, time: '18:00' };
    $('#wkOn').checked = w.on !== false;
    $('#wkDay').value = String(w.day);
    $('#wkTime').value = w.time || '18:00';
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

  /* ---------------- Split into parts ---------------- */

  const splitDlg = $('#splitDlg');
  let splitting = null;          // { task, adding, existing, min, max }

  function splitNamesHtml(n, start) {
    const old = Array.from(document.querySelectorAll('#splitNames input')).map(i => i.value);
    let html = '';
    for (let i = 0; i < n; i++) {
      html += '<label>Part ' + (start + i + 1) + ' <input type="text" maxlength="120" autocomplete="off" placeholder="Part ' + (start + i + 1) + '" value="' + esc(old[i] || '') + '"></label>';
    }
    return html;
  }

  function setSplitCount(n) {
    const sp = splitting;
    n = Math.max(sp.min, Math.min(sp.max, n));
    sp.n = n;
    $('#splitCount').textContent = String(n);
    $('#splitUnit').textContent = n === 1 ? 'part' : 'parts';
    $('#splitMinus').disabled = n <= sp.min;
    $('#splitPlus').disabled = n >= sp.max;
    $('#splitNames').innerHTML = splitNamesHtml(n, sp.existing);
  }

  function openSplit(task, adding) {
    const existing = kidsOf(task.id).length;
    if (existing >= 10) { toast('This plan has 10 parts', 'That is the most. Remove one to add another.', true); return; }
    splitting = { task: task, adding: adding || existing > 0, existing: existing, min: existing ? 1 : 2, max: 10 - existing };
    $('#splitHeading').textContent = splitting.adding ? 'Add parts' : 'Split into parts';
    $('#splitSave').textContent = splitting.adding ? 'Add' : 'Split';
    $('#splitInfo').textContent = splitting.adding
      ? '"' + task.title + '" has ' + existing + (existing === 1 ? ' part' : ' parts') + '. A task can have up to 10.'
      : '"' + task.title + '": choose 2 to 10 parts.' + (task.block_start ? ' Its time block is removed; give the parts a time instead.' : '');
    $('#splitNames').innerHTML = '';
    setSplitCount(splitting.adding ? 1 : 4);
    if (typeof splitDlg.showModal === 'function') splitDlg.showModal(); else splitDlg.setAttribute('open', '');
  }

  function saveSplit() {
    const sp = splitting;
    if (!sp) return;
    const names = Array.from(document.querySelectorAll('#splitNames input')).map(i => i.value.trim());
    const job = { kind: 'split', id: sp.task.id, parts: names, qid: newId() };
    const t = cache.tasks.find(x => x.id === sp.task.id);
    if (t) { t.block_start = ''; t.block_end = ''; cache.tasks = cache.tasks.concat(localParts(t, names, sp.existing, job.qid)); }
    expandedPlans.add(sp.task.id);
    expanded.delete(sp.task.id);
    enqueue(job);
    save(KEYS.cache, cache);
    splitDlg.close();
    splitting = null;
    render();
  }

  $('#splitMinus').addEventListener('click', () => setSplitCount(splitting.n - 1));
  $('#splitPlus').addEventListener('click', () => setSplitCount(splitting.n + 1));
  $('#splitForm').addEventListener('submit', e => { e.preventDefault(); saveSplit(); });
  $('#splitCancel').addEventListener('click', () => splitDlg.close());

  /* ---------------- Log a done task ---------------- */

  const logDlg = $('#logDlg');

  function openLogDone() {
    const now = new Date();
    $('#logTitle').value = '';
    $('#logDetails').value = '';
    setRadio('logArea', 'personal');
    $('#logDate').value = dayStr(now);
    $('#logTime').value = pad(now.getHours()) + ':' + pad(now.getMinutes());
    $('#logError').textContent = '';
    if (typeof logDlg.showModal === 'function') logDlg.showModal(); else logDlg.setAttribute('open', '');
    $('#logTitle').focus();
  }

  $('#logForm').addEventListener('submit', e => {
    e.preventDefault();
    const title = $('#logTitle').value.trim();
    if (!title) { $('#logError').textContent = 'Say what you finished.'; return; }
    const at = ($('#logDate').value || today()) + ' ' + ($('#logTime').value || hm(stamp(new Date())));
    const match = openTasks().find(t => !t._local && !hasKids(t) && t.title.toLowerCase() === title.toLowerCase());
    if (match) {
      setTaskStatus(match.id, 'done');
      toast('Ticked off: ' + match.title, 'It was already on your list.');
    } else {
      const job = { kind: 'log_done', qid: newId(), fields: { title: title, details: $('#logDetails').value.trim(), area: radio('logArea') || 'personal', completed_at: at } };
      cache.tasks.push(Object.assign(localTask({ qid: job.qid, fields: { title: title, area: job.fields.area, details: job.fields.details } }),
        { status: 'done', completed_at: at, logged: true }));
      enqueue(job);
      toast('Logged as done: ' + title, 'Counts in your weekly review as unplanned.');
    }
    save(KEYS.cache, cache);
    logDlg.close();
    render();
  });
  $('#logCancel').addEventListener('click', () => logDlg.close());

  /* ---------------- Bin ---------------- */

  const binDlg = $('#binDlg');
  const KIND_NAMES = { task: 'Task', note: 'Note', photo: 'Photo' };

  function renderBin() {
    const items = cache.bin || [];
    const days = cache.binDays || 3;
    $('#binInfo').textContent = items.length
      ? 'Deleted tasks, notes and photos wait here for ' + days + ' days, then they are deleted for good.'
      : 'The bin is empty. Deleted tasks, notes and photos wait here for ' + days + ' days.';
    $('#binEmpty').hidden = !items.length;
    $('#binEmpty').textContent = 'Empty bin';
    delete $('#binEmpty').dataset.confirm;
    $('#binRows').innerHTML = items.map(b => {
      const left = Math.max(0, Math.ceil((parse(b.expires) - new Date()) / 86400000));
      return '<div class="bin-row" data-bin="' + esc(b.id) + '">' +
        '<div><span class="bin-kind">' + KIND_NAMES[b.kind] + '</span><b>' + esc(b.title) + '</b>' +
        '<small>' + (b.parts ? 'With ' + b.parts + (b.parts === 1 ? ' part' : ' parts') + '. ' : '') +
          'Deleted ' + esc(relDayLower(b.deleted_at)) + ' ' + esc(hm(b.deleted_at)) + '. ' +
          (b._local ? 'Saving…' : left <= 1 ? 'Gone within a day.' : 'Gone in ' + left + ' days.') + '</small></div>' +
        (b._local ? '' : '<div class="row-actions"><button class="pill" type="button" data-bin-act="restore">Restore</button>' +
          '<button class="pill danger" type="button" data-bin-act="purge">Delete now</button></div>') +
      '</div>';
    }).join('');
  }

  function openBin() {
    renderBin();
    if (typeof binDlg.showModal === 'function') binDlg.showModal(); else binDlg.setAttribute('open', '');
  }

  $('#binRows').addEventListener('click', e => {
    const b = e.target.closest('[data-bin-act]');
    if (!b) return;
    const id = b.closest('[data-bin]').dataset.bin;
    const item = (cache.bin || []).find(x => x.id === id);
    if (!item) return;
    if (b.dataset.binAct === 'purge' && !b.dataset.confirm) { b.dataset.confirm = '1'; b.textContent = 'Tap again: gone for good'; return; }
    cache.bin = cache.bin.filter(x => x.id !== id);
    enqueue({ kind: b.dataset.binAct === 'restore' ? 'restore' : 'purge', id: id });
    if (b.dataset.binAct === 'restore') toast('Restoring: ' + item.title, 'It is back after the next sync.');
    save(KEYS.cache, cache);
    renderBin();
    render();
  });
  $('#binEmpty').addEventListener('click', () => {
    const b = $('#binEmpty');
    if (!b.dataset.confirm) { b.dataset.confirm = '1'; b.textContent = 'Tap again: delete everything for good'; return; }
    cache.bin = [];
    enqueue({ kind: 'purge', id: '*' });
    save(KEYS.cache, cache);
    renderBin();
    render();
  });
  $('#binClose').addEventListener('click', () => binDlg.close());

  /* ---------------- Import a shooting plan ---------------- */

  const importDlg = $('#importDlg');
  let imp = null;                // { rows: [[...]], file, map: {line, conditions, location, description} }
  const MAP_KEYS = ['line', 'conditions', 'location', 'description'];
  const MAP_RULES = {
    line: /^(line|lines|line ?(no|nr|number|#)|script ?line|#|no\.?|nr\.?|number|scene ?(no|nr|number|#)?|shot ?(no|nr|#)?|zeile)\b/i,
    conditions: /(condition|weather|light|time of day|tod|day ?\/ ?night|int ?\/ ?ext|bedingung|wetter)/i,
    location: /(location|place|set\b|where|ort|drehort|schauplatz)/i,
    description: /(description|desc|action|what|content|summary|scene description|beschreibung|inhalt|notes?)/i,
  };

  function parseCsv(text) {
    text = text.replace(/^﻿/, '');
    const first = text.split(/\r?\n/)[0] || '';
    const delim = [';', '\t', ','].map(d => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
    const rows = [];
    let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') q = false;
        else cell += c;
      } else if (c === '"' && cell === '') q = true;
      else if (c === delim) { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); rows.push(row); row = []; cell = '';
      } else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }

  /* A small .xlsx reader: the file is a zip of XML parts. Reads the first sheet. */
  async function readXlsx(buf) {
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 70000); i--) { if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; } }
    if (eocd < 0) throw new Error('This is not an .xlsx file. Save it from Excel as .xlsx or .csv.');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const entries = {};
    const dec = new TextDecoder();
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      const off = dv.getUint32(p + 42, true);
      entries[dec.decode(u8.subarray(p + 46, p + 46 + nlen))] = { method, csize, off };
      p += 46 + nlen + xlen + clen;
    }
    const read = async name => {
      const e = entries[name];
      if (!e) return null;
      const start = e.off + 30 + dv.getUint16(e.off + 26, true) + dv.getUint16(e.off + 28, true);
      const data = u8.subarray(start, start + e.csize);
      if (e.method === 0) return dec.decode(data);
      if (e.method !== 8 || typeof DecompressionStream === 'undefined') throw new Error('This browser cannot open .xlsx files. Save the plan as .csv instead.');
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return dec.decode(await new Response(stream).arrayBuffer());
    };
    const xml = s => new DOMParser().parseFromString(s, 'application/xml');
    const tags = (node, name) => Array.from(node.getElementsByTagNameNS('*', name));
    const text = node => tags(node, 't').map(t => t.textContent).join('');

    const shared = [];
    const ss = await read('xl/sharedStrings.xml');
    if (ss) tags(xml(ss), 'si').forEach(si => shared.push(text(si)));

    let sheetPath = '';
    const wb = await read('xl/workbook.xml'), rels = await read('xl/_rels/workbook.xml.rels');
    if (wb && rels) {
      const first = tags(xml(wb), 'sheet')[0];
      const rid = first && (first.getAttribute('r:id') || first.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id'));
      const rel = tags(xml(rels), 'Relationship').find(r => r.getAttribute('Id') === rid);
      if (rel) { const t = rel.getAttribute('Target').replace(/^\//, ''); sheetPath = t.indexOf('xl/') === 0 ? t : 'xl/' + t; }
    }
    if (!entries[sheetPath]) sheetPath = Object.keys(entries).filter(k => /^xl\/worksheets\/[^/]+\.xml$/.test(k)).sort()[0];
    const sheet = sheetPath && await read(sheetPath);
    if (!sheet) throw new Error('No sheet found in this file.');
    const colNum = ref => { let n = 0; const m = String(ref).match(/^[A-Z]+/); (m ? m[0] : 'A').split('').forEach(ch => { n = n * 26 + ch.charCodeAt(0) - 64; }); return n - 1; };
    const rows = [];
    tags(xml(sheet), 'row').forEach(r => {
      const row = [];
      tags(r, 'c').forEach(c => {
        const t = c.getAttribute('t');
        const v = tags(c, 'v')[0];
        let val = '';
        if (t === 's') val = shared[Number(v && v.textContent)] || '';
        else if (t === 'inlineStr') val = text(c);
        else if (t === 'b') val = v && v.textContent === '1' ? 'TRUE' : 'FALSE';
        else if (v) { val = v.textContent; if (/^-?\d+\.\d{6,}$/.test(val)) val = String(Number(Number(val).toPrecision(10))); }
        row[colNum(c.getAttribute('r'))] = val;
      });
      for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = '';
      rows.push(row);
    });
    return rows;
  }

  const colLetter = i => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };

  function autoMap(header) {
    const map = {}, used = new Set();
    MAP_KEYS.forEach(k => {
      const i = header.findIndex((h, j) => !used.has(j) && MAP_RULES[k].test(String(h).trim()));
      if (i !== -1) { map[k] = i; used.add(i); }
    });
    return map;
  }

  function impData() {
    const hasHeader = $('#impHeader').checked;
    const rows = imp.rows.filter(r => r.some(c => String(c).trim()));
    const header = hasHeader ? rows[0] || [] : [];
    const body = hasHeader ? rows.slice(1) : rows;
    const m = {};
    document.querySelectorAll('[data-map]').forEach(sel => { m[sel.dataset.map] = sel.value === '' ? -1 : Number(sel.value); });
    const width = Math.max(0, ...rows.map(r => r.length));
    const scenes = body.map((r, i) => {
      const get = k => (m[k] >= 0 ? String(r[m[k]] || '').trim() : '');
      const line = get('line') || String(i + 1);
      const f = { line: line, conditions: get('conditions'), location: get('location'), description: get('description') };
      const extra = [];
      for (let j = 0; j < width; j++) {
        if (MAP_KEYS.some(k => m[k] === j)) continue;
        const v = String(r[j] || '').trim();
        if (v) extra.push((header[j] ? String(header[j]).trim() : 'Column ' + colLetter(j)) + ': ' + v);
      }
      const title = ['Line ' + line, f.location, f.conditions].filter(Boolean).join(' · ');
      const details = [f.description].concat(extra).filter(Boolean).join('\n');
      return { title: title, details: details, meta: Object.assign({}, f, extra.length ? { extra: extra } : {}) };
    });
    return { scenes, header, width };
  }

  function fillImportControls() {
    const rows = imp.rows.filter(r => r.some(c => String(c).trim()));
    const hasHeader = $('#impHeader').checked;
    const header = rows[0] || [];
    const width = Math.max(0, ...rows.map(r => r.length));
    const opts = '<option value="">Not in the file</option>' + Array.from({ length: width }, (_, j) =>
      '<option value="' + j + '">' + colLetter(j) + (hasHeader && header[j] ? ': ' + esc(String(header[j]).slice(0, 30)) : '') + '</option>').join('');
    const map = hasHeader ? autoMap(header) : {};
    if (hasHeader && !Object.keys(map).length) { MAP_KEYS.forEach((k, i) => { if (i < width) map[k] = i; }); }
    if (!hasHeader) MAP_KEYS.forEach((k, i) => { if (i < width) map[k] = i; });
    document.querySelectorAll('[data-map]').forEach(sel => {
      sel.innerHTML = opts;
      sel.value = map[sel.dataset.map] === undefined ? '' : String(map[sel.dataset.map]);
    });
    fillRange();
  }

  function fillRange() {
    const { scenes } = impData();
    const opts = scenes.map((s, i) => '<option value="' + i + '">' + esc(s.meta.line) + '</option>').join('');
    $('#impFrom').innerHTML = opts;
    $('#impTo').innerHTML = opts;
    $('#impFrom').value = '0';
    $('#impTo').value = String(Math.max(0, scenes.length - 1));
    renderImportPreview();
  }

  function impChunks() {
    const { scenes } = impData();
    let a = Number($('#impFrom').value) || 0, b = Number($('#impTo').value);
    if (isNaN(b)) b = scenes.length - 1;
    if (b < a) { const t = a; a = b; b = t; }
    const pick = scenes.slice(a, b + 1);
    const parts = Math.min(Number(radio('impSplit')) || 1, pick.length || 1);
    const size = Math.ceil(pick.length / parts);
    const chunks = [];
    for (let i = 0; i < parts; i++) {
      const sc = pick.slice(i * size, (i + 1) * size);
      if (!sc.length) continue;
      const range = sc[0].meta.line === sc[sc.length - 1].meta.line ? 'Line ' + sc[0].meta.line : 'Lines ' + sc[0].meta.line + '–' + sc[sc.length - 1].meta.line;
      chunks.push({ title: range, scenes: sc });
    }
    return chunks;
  }

  function renderImportPreview() {
    const chunks = impChunks();
    const total = chunks.reduce((n, c) => n + c.scenes.length, 0);
    const first = chunks[0] ? chunks[0].scenes.slice(0, 4) : [];
    const proj = $('#impProject').value ? cache.tasks.find(t => t.id === $('#impProject').value) : null;
    const pname = proj ? proj.title : $('#impName').value.trim() || 'Shooting plan';
    $('#impNameRow').hidden = Boolean(proj);
    $('#impPreview').innerHTML = total
      ? '<p><b>' + total + (total === 1 ? ' scene' : ' scenes') + ' in ' + chunks.length + (chunks.length === 1 ? ' task' : ' tasks') + ', in the project "' + esc(pname) + '"</b></p>' +
        '<ul class="mini">' + chunks.map(c => '<li>' + esc(c.title) + '<small>' + c.scenes.length + ' scenes</small></li>').join('') + '</ul>' +
        '<p class="hint">First scenes:</p><ul class="mini scenes">' + first.map(s => '<li><b>' + esc(s.title) + '</b>' + (s.details ? '<span>' + esc(s.details.split('\n')[0]) + '</span>' : '') + '</li>').join('') + '</ul>'
      : '<p class="hint">No rows found.</p>';
    $('#impGo').disabled = !total;
  }

  function openImport(projectId) {
    imp = null;
    const films = cache.tasks.filter(t => !t.parent_id && t.status !== 'binned' && metaOf(t).kind === 'film' && !t._local);
    $('#impProject').innerHTML = '<option value="">A new project</option>' +
      films.map(f => '<option value="' + esc(f.id) + '">' + esc(f.title) + '</option>').join('');
    $('#impProject').value = projectId && films.some(f => f.id === projectId) ? projectId : '';
    $('#impFile').value = '';
    $('#impBody').hidden = true;
    $('#impError').textContent = '';
    $('#impGo').disabled = true;
    setRadio('impSplit', '1');
    setRadio('impArea', 'personal');
    if (typeof importDlg.showModal === 'function') importDlg.showModal(); else importDlg.setAttribute('open', '');
  }

  $('#impFile').addEventListener('change', async () => {
    const f = $('#impFile').files && $('#impFile').files[0];
    $('#impError').textContent = '';
    if (!f) return;
    try {
      let rows;
      if (/\.xlsx$/i.test(f.name)) rows = await readXlsx(await f.arrayBuffer());
      else if (/\.xls$/i.test(f.name)) throw new Error('Old .xls files cannot be read. In Excel, save it as .xlsx or .csv.');
      else rows = parseCsv(await f.text());
      rows = rows.filter(r => r.some(c => String(c).trim()));
      if (!rows.length) throw new Error('The file has no rows.');
      imp = { rows: rows, file: f.name };
      $('#impName').value = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
      const header = rows[0];
      $('#impHeader').checked = Object.keys(autoMap(header)).length > 0 || header.every(c => isNaN(Number(c)) || !String(c).trim());
      fillImportControls();
      $('#impBody').hidden = false;
    } catch (err) {
      $('#impBody').hidden = true;
      $('#impError').textContent = String(err && err.message || err);
    }
  });
  $('#impHeader').addEventListener('change', fillImportControls);
  importDlg.addEventListener('change', e => {
    if (e.target.closest('[data-map]')) fillRange();
    else if (e.target.closest('#impFrom, #impTo, #impProject, input[name="impSplit"]')) renderImportPreview();
  });
  $('#impName').addEventListener('input', renderImportPreview);
  $('#impCancel').addEventListener('click', () => importDlg.close());
  $('#importForm').addEventListener('submit', e => {
    e.preventDefault();
    if (!imp) return;
    const chunks = impChunks();
    if (!chunks.length) return;
    const projectId = $('#impProject').value || undefined;
    const proj = projectId ? cache.tasks.find(t => t.id === projectId) : null;
    const job = { kind: 'import', qid: newId(), plan: { name: proj ? proj.title : $('#impName').value.trim() || 'Shooting plan', file: imp.file,
      projectId: projectId, area: proj ? proj.area : radio('impArea') || 'personal', horizon: 'long', chunks: chunks } };
    if (proj) expandedPlans.add(proj.id);
    cache.tasks = cache.tasks.concat(importPlaceholders(job));
    enqueue(job);
    save(KEYS.cache, cache);
    importDlg.close();
    go('long');
    if (!configured() || !navigator.onLine) toast('Import saved on this device', 'It is sent when you are online and connected.');
  });

  /* ---------------- Resources ---------------- */

  const resDlg = $('#resDlg');
  let resEditing = null;         // the resource being edited, or null when adding
  let resTaskId = null;

  function openResDlg(res, taskId) {
    const t = cache.tasks.find(x => x.id === taskId);
    if (!t) return;
    if (t._local) { toast('Still saving', 'Add resources once the task has synced.', true); return; }
    resEditing = res || null;
    resTaskId = taskId;
    $('#resHeading').textContent = res ? 'Edit resource' : 'Add resource';
    $('#resFor').textContent = 'For: ' + (isScene(t) ? 'Line ' + metaOf(t).line + (parentOf(t) ? ', ' + parentOf(t).title : '') : t.title);
    $('#resName').value = res ? res.name : '';
    $('#resNote').value = res ? res.note || '' : '';
    $('#resError').textContent = '';
    $('#resError').className = 'test-result';
    $('#resSave').textContent = res ? 'Save' : 'Add';
    $('#resCancel').textContent = res ? 'Cancel' : 'Done';
    const del = $('#resDelete');
    del.hidden = !res;
    del.textContent = 'Delete';
    delete del.dataset.confirm;
    if (typeof resDlg.showModal === 'function') resDlg.showModal(); else resDlg.setAttribute('open', '');
    $('#resName').focus();
  }

  function toggleResource(r) {
    r.status = r.status === 'got' ? 'needed' : 'got';
    enqueue({ kind: 'res_update', id: r.id, fields: { status: r.status } });
    save(KEYS.cache, cache);
    render();
  }

  $('#resForm').addEventListener('submit', e => {
    e.preventDefault();
    const name = $('#resName').value.trim();
    const note = $('#resNote').value.trim();
    const out = $('#resError');
    if (!name) { out.textContent = 'Write what is needed.'; out.className = 'test-result bad'; $('#resName').focus(); return; }
    if (resEditing) {
      const r = cache.resources.find(x => x.id === resEditing.id);
      if (r) { r.name = name; r.note = note; }
      enqueue({ kind: 'res_update', id: resEditing.id, fields: { name: name, note: note } });
      save(KEYS.cache, cache);
      resDlg.close();
    } else {
      const job = { kind: 'res_add', qid: newId(), task_id: resTaskId, name: name, note: note };
      cache.resources.push({ id: 'local-' + job.qid, task_id: resTaskId, name: name, note: note, status: 'needed', _local: true });
      enqueue(job);
      save(KEYS.cache, cache);
      $('#resName').value = '';
      $('#resNote').value = '';
      out.textContent = 'Added: ' + name + '. Add another, or tap Done.';
      out.className = 'test-result ok';
      $('#resName').focus();
    }
    render();
  });
  $('#resCancel').addEventListener('click', () => resDlg.close());
  $('#resDelete').addEventListener('click', () => {
    const b = $('#resDelete');
    if (!resEditing) return;
    if (!b.dataset.confirm) { b.dataset.confirm = '1'; b.textContent = 'Tap again to delete'; return; }
    cache.resources = cache.resources.filter(x => x.id !== resEditing.id);
    enqueue({ kind: 'res_delete', id: resEditing.id });
    save(KEYS.cache, cache);
    resDlg.close();
    render();
  });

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

  let lastShort = 'today';
  function go(v) {
    view = v;
    detailId = v === 'task' ? detailId : null;
    if (v === 'today' || v === 'week') lastShort = v;        // Done is a look back; coming back starts at Today or Week
    if (selecting) { selecting = null; selected.clear(); }
    render();
    window.scrollTo(0, 0);
  }
  document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => {
    go(b.dataset.view === 'today' ? (view === 'today' || view === 'week' || view === 'done' ? 'today' : lastShort) : b.dataset.view);
  }));

  /* Long press on a task, plan, note or photo: start selecting with that item ticked. */
  (() => {
    let timer = null, startX = 0, startY = 0, target = null;
    const cancel = () => { clearTimeout(timer); timer = null; target = null; };
    $('#main').addEventListener('pointerdown', e => {
      if (e.button && e.button !== 0) return;
      const el = e.target.closest('.task[data-id], .plan[data-id], .note[data-note], .note[data-photo]');
      if (!el || e.target.closest('input, textarea, select, a, .row-actions, .note-actions, .res-list, .add-res')) return;
      const id = el.dataset.id || el.dataset.note || el.dataset.photo;
      if (!id || /^local-/.test(id)) return;
      target = el; startX = e.clientX; startY = e.clientY;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const kind = el.dataset.id ? 'tasks' : 'notes';
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 800);
        if (navigator.vibrate) { try { navigator.vibrate(25); } catch (err) { /* not allowed */ } }
        if (selecting === kind) { if (selected.has(id)) selected.delete(id); else selected.add(id); render(); }
        else startSelecting(kind, id);
        cancel();
      }, 550);
    });
    $('#main').addEventListener('pointermove', e => {
      if (timer && (Math.abs(e.clientX - startX) > 10 || Math.abs(e.clientY - startY) > 10)) cancel();
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(n => $('#main').addEventListener(n, () => { if (timer) cancel(); }));
    window.addEventListener('scroll', () => { if (timer) cancel(); }, { passive: true });
    $('#main').addEventListener('contextmenu', e => {
      if (e.target.closest('.task, .plan, .note') && !e.target.closest('a, input, textarea')) e.preventDefault();
    });
  })();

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
    if (suppressClick) { suppressClick = false; e.preventDefault(); return; }
    if (e.target.closest('[data-open-settings]')) { openSettings(); return; }
    if (e.target.closest('[data-back]')) { go(prevView); return; }
    const addRes = e.target.closest('[data-add-res]');
    if (addRes) { openResDlg(null, addRes.dataset.addRes); return; }
    const resAct = e.target.closest('[data-res-act]');
    if (resAct) {
      const r = (cache.resources || []).find(x => x.id === resAct.closest('[data-res]').dataset.res);
      if (r && !r._local) { if (resAct.dataset.resAct === 'toggle') toggleResource(r); else openResDlg(r, r.task_id); }
      return;
    }
    if (e.target.closest('[data-add-task]')) { openEditor(null); return; }
    const sub = e.target.closest('.subtab[data-view]');
    if (sub) { go(sub.dataset.view); return; }
    if (e.target.closest('[data-open-bin]')) { openBin(); return; }
    if (e.target.closest('[data-log-done]')) { openLogDone(); return; }
    if (e.target.closest('[data-add-long]')) { openEditor(null, { horizon: 'long' }); return; }
    if (e.target.closest('[data-import]')) { openImport(); return; }
    const wk = e.target.closest('[data-week]');
    if (wk && !wk.disabled) { reviewWeek = Math.min(0, reviewWeek + Number(wk.dataset.week)); render(); return; }
    if (e.target.closest('[data-save-summary]')) {
      enqueue({ kind: 'weekly_summary', week: weekStart(reviewWeek) });
      if (!configured() || !navigator.onLine) toast('Summary queued', 'It is saved to Drive when you are online.');
      return;
    }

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
      if (n) openEditor(null, { noteId: n.id, title: n.title, details: n.body, area: n.area,
        horizon: /\blong[\s-]?term\b/i.test(n.title + ' ' + n.body) ? 'long' : 'short' });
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
    const id = btn.closest('[data-id]').dataset.id;
    const task = cache.tasks.find(t => t.id === id);
    const act = btn.dataset.act;
    if (!task || task._local) return;
    if (act === 'select') {
      if (selected.has(id)) selected.delete(id); else selected.add(id);
      render();
      return;
    }
    if (act === 'toggle') { if (expanded.has(id)) expanded.delete(id); else expanded.add(id); render(); }
    else if (act === 'toggle-plan') { if (expandedPlans.has(id)) expandedPlans.delete(id); else expandedPlans.add(id); render(); }
    else if (act === 'open') openDetail(id);
    else if (act === 'import-more') openImport(id);
    else if (act === 'edit') openEditor(task);
    else if (act === 'done') setTaskStatus(id, 'done');
    else if (act === 'reopen') setTaskStatus(id, 'open');
    else if (act === 'split') openSplit(task, false);
    else if (act === 'add-parts') openSplit(task, true);
    else if (act === 'to-long') moveHorizon([id], 'long');
    else if (act === 'to-short') {
      if (hasKids(task) && !isShoot(task)) moveHorizon([id], 'short');
      else openEditor(task, { moveShort: true });
    } else if (act === 'delete') {
      if (btn.dataset.confirm) {
        expanded.delete(id);
        binTask(id);
        save(KEYS.cache, cache);
        render();
        toast('Moved to the bin: ' + task.title, binText() + (task.block_start ? ' Its calendar block is removed.' : ''));
      } else { btn.dataset.confirm = '1'; btn.textContent = 'Tap again to delete'; }
    }
  });

  /* Short term <-> long term without a dialog (to long term, or a whole plan to short term). */
  function moveHorizon(ids, h) {
    let n = 0;
    ids.forEach(id => {
      const t = cache.tasks.find(x => x.id === id);
      if (!t || t._local || hz(t) === h) return;
      const fields = { horizon: h };
      if (h === 'short' && !hasKids(t)) fields.when = 'none';
      patchTask(t, fields);
      enqueue({ kind: 'update', id: id, fields: fields });
      n++;
    });
    save(KEYS.cache, cache);
    render();
    if (n) toast((n === 1 ? 'Moved' : n + ' moved') + ' to ' + (h === 'long' ? 'long term' : 'short term'),
      h === 'long' ? 'Calendar blocks are removed. Find it under Long term.' : 'In Short term, Anytime. Give it a time when you are ready.');
  }

  // editor
  document.querySelectorAll('input[name="edWhen"], input[name="edHorizon"]').forEach(r => r.addEventListener('change', showWhenFields));
  $('#edParts').addEventListener('change', showWhenFields);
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
    } else if (act === 'horizon') {
      moveHorizon(Array.from(selected), view === 'long' ? 'short' : 'long');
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
    binItem('note', editingNote.id);
    save(KEYS.cache, cache);
    noteDlg.close();
    toast('Moved to the bin: ' + editingNote.title, binText());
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
    const old = cache.weekly || { on: true, day: 0, time: '18:00' };
    const w = { on: $('#wkOn').checked, day: Number($('#wkDay').value), time: $('#wkTime').value || '18:00' };
    if (w.on !== (old.on !== false) || w.day !== Number(old.day) || w.time !== old.time) {
      cache.weekly = w;
      queue = queue.filter(j => j.kind !== 'weekly_set');
      enqueue({ kind: 'weekly_set', weekly: w });
    }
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
    const anyDialog = Array.from(document.querySelectorAll('dialog')).some(d => d.open);
    if (selecting && e.key === 'Escape' && !anyDialog) { stopSelecting(); return; }
    if (typing || anyDialog || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'r' || e.key === 'R') { e.preventDefault(); openRecorder(); }
    else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); openEditor(null); }
    else if (e.key === 'i' || e.key === 'I') { e.preventDefault(); openImport(); }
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
  window.__va = { state: () => ({ settings, cache, queue, failed, outbox }), render, flush, readXlsx, parseCsv };
})();
