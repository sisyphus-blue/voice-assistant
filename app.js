'use strict';

/* Voice Assistant: phone and PC app.
 * Records speech, keeps it on the device until the backend confirms it,
 * and shows today's blocks, the week, notes and a weekly review. */

(() => {
  const KEYS = { settings: 'va.settings', cache: 'va.cache', queue: 'va.queue', failed: 'va.failed' };
  const LOCALE = 'en-GB';

  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } };

  let settings = Object.assign({ url: '', token: '', lang: 'en-GB' }, load(KEYS.settings, {}));
  let cache = Object.assign({ tasks: [], notes: [], pending: [], workerSeen: '', aiMode: '', syncedAt: '' }, load(KEYS.cache, {}));
  let queue = load(KEYS.queue, []);
  let failed = load(KEYS.failed, []);
  let view = 'today';
  let flushing = false;
  let syncing = false;
  const expanded = new Set();

  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const configured = () => Boolean(settings.url && settings.token);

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

  /* ---------------- Queue: nothing you say is lost offline ---------------- */

  function newId() { return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

  function enqueue(job) {
    job.qid = job.qid || newId();
    queue.push(job);
    save(KEYS.queue, queue);
    updateSyncState();
    flush();
  }

  async function flush() {
    if (flushing || !configured() || !navigator.onLine) { updateSyncState(); return; }
    flushing = true;
    updateSyncState();
    try {
      while (queue.length) {
        const job = queue[0];
        try {
          const data = job.kind === 'capture'
            ? await api('capture', { text: job.text, clientId: job.qid, recordedAt: job.recordedAt })
            : await api('status', { id: job.id, status: job.status });
          queue.shift();
          save(KEYS.queue, queue);
          if (job.kind === 'capture') showResults(data);
        } catch (err) {
          if (err.network) break;                       // keep it, try again later
          if (err.config) { toast('Check your settings', err.message, true); break; }
          job.tries = (job.tries || 0) + 1;
          job.error = err.message;
          if (job.tries >= 3) {
            queue.shift();
            if (job.kind === 'capture') { failed.push(job); save(KEYS.failed, failed); }
            toast('Could not process a recording', err.message, true);
          }
          save(KEYS.queue, queue);
          if (job.tries < 3) break;
        }
      }
    } finally {
      flushing = false;
      updateSyncState();
    }
    await sync();
  }

  async function sync() {
    if (syncing || !configured() || !navigator.onLine) { updateSyncState(); return; }
    syncing = true;
    updateSyncState();
    try {
      const data = await api('sync');
      cache = { tasks: data.tasks || [], notes: data.notes || [], pending: data.pending || [],
                workerSeen: data.workerSeen || '', aiMode: data.aiMode || '', syncedAt: stamp(new Date()) };
      applyPendingStatus();
      save(KEYS.cache, cache);
      render();
    } catch (err) {
      if (!err.network) toast('Sync failed', err.message, true);
    } finally {
      syncing = false;
      updateSyncState();
    }
  }

  function applyPendingStatus() {
    queue.filter(j => j.kind === 'status').forEach(j => {
      const t = cache.tasks.find(x => x.id === j.id);
      if (t) { t.status = j.status; t.completed_at = j.status === 'done' ? (j.at || stamp(new Date())) : ''; }
    });
  }

  function setTaskStatus(id, status) {
    const t = cache.tasks.find(x => x.id === id);
    if (!t) return;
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
    if (queue.length) {
      label.textContent = queue.length + ' waiting';
      btn.classList.add('waiting');
      if (!configured()) label.textContent += ', not connected';
      else if (!navigator.onLine) label.textContent += ', offline';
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
      else if (r.kind === 'note') toast('Note saved: ' + r.title, (r.tags || []).map(x => '#' + x).join(' '));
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

  function taskRow(t, opts) {
    opts = opts || {};
    const done = t.status === 'done';
    const time = t.block_start
      ? esc(hm(t.block_start)) + '<small>' + esc(hm(t.block_end)) + '</small>'
      : '<small>' + (t.due_date ? 'due' : 'no time') + '</small>';
    const meta = [];
    if (opts.showDay && t.block_start) meta.push(esc(relDay(t.block_start)));
    if (t.due_date) {
      const late = !done && t.due_date < today();
      meta.push('<span class="' + (late ? 'due-late' : '') + '">Due ' + esc(relDayLower(t.due_date)) + '</span>');
    }
    if (done && t.completed_at) meta.push('Done ' + esc(hm(t.completed_at)));
    const isOpen = expanded.has(t.id);
    return '<div class="task ' + esc(t.area) + (done ? ' done' : '') + '" data-id="' + esc(t.id) + '">' +
      '<div class="time">' + time + '</div>' +
      '<div class="body">' +
        '<button class="title" type="button" data-act="toggle" aria-expanded="' + isOpen + '">' + esc(t.title) + '</button>' +
        (meta.length ? '<p class="meta">' + meta.join(', ') + '</p>' : '') +
        (isOpen ? '<div class="more">' +
          (t.details ? '<p>' + esc(t.details) + '</p>' : '') +
          '<p class="meta">' + (t.area === 'work' ? 'Work' : 'Personal') + ', added ' + esc(relDayLower(t.created)) + ' ' + esc(hm(t.created)) + '</p>' +
          '<div class="row-actions">' +
            '<button class="pill" type="button" data-act="' + (done ? 'reopen' : 'done') + '">' + (done ? 'Reopen' : 'Mark done') + '</button>' +
            '<button class="pill danger" type="button" data-act="delete">Delete task</button>' +
          '</div></div>' : '') +
      '</div>' +
      '<button class="check" type="button" data-act="' + (done ? 'reopen' : 'done') + '" aria-label="' +
        (done ? 'Reopen ' : 'Mark done: ') + esc(t.title) + '"><span></span></button>' +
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
    const items = cache.pending || [];
    if (!items.length) return '';
    const seen = cache.workerSeen
      ? 'Your PC last checked in ' + relDayLower(cache.workerSeen) + ' at ' + hm(cache.workerSeen) + '.'
      : 'Your PC has not checked in yet. Start the worker on your PC.';
    return '<div class="group waiting"><h2>Waiting for your PC</h2>' +
      items.map(p => '<div class="waiting-item"><span class="when">' + esc(relDay(p.created)) + ' ' + esc(hm(p.created)) + '</span>' +
        '<p>' + esc(p.text) + '</p></div>').join('') +
      '<p class="review-note">' + esc(seen) + ' These will be sorted into tasks and notes when it is on.</p></div>';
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
    html += group('Done today', done);
    if (configured() && !late.length && !list.length && !done.length && !(cache.pending || []).length) {
      html += '<div class="empty"><strong>Nothing planned today</strong>Tap the red button and say what you need to do, ' +
        'for example: "Send the supplier report to Maria by Friday."</div>';
    }
    $('#view-today').innerHTML = html;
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
    html += group('No date', backlog);
    const count = open.filter(t => { const k = t.block_start ? t.block_start.slice(0, 10) : t.due_date; return k && k < end; }).length;
    $('#dayTitle').textContent = 'Next 7 days';
    $('#daySub').textContent = count ? count + (count === 1 ? ' task planned' : ' tasks planned') : 'Nothing planned';
    if (!html) html = '<div class="empty"><strong>A clear week</strong>New tasks you record will land here in free time slots.</div>';
    $('#view-week').innerHTML = html;
  }

  function renderNotes() {
    const q = $('#noteSearch').value.trim().toLowerCase();
    const notes = cache.notes.filter(n => !q ||
      (n.title + ' ' + n.body + ' ' + (n.tags || []).join(' ')).toLowerCase().indexOf(q) !== -1);
    $('#dayTitle').textContent = 'Notes';
    $('#daySub').textContent = cache.notes.length ? cache.notes.length + ' recent ideas and notes' : 'Ideas you record show up here';
    $('#notesList').innerHTML = notes.length ? notes.map(n =>
      '<article class="note" data-note="' + esc(n.id) + '">' +
        '<h3>' + esc(n.title) + '</h3>' +
        '<p class="meta">' + esc(relDay(n.created)) + ' ' + esc(hm(n.created)) + ', <span class="area-' + esc(n.area) + '">' +
          (n.area === 'work' ? 'Work' : 'Personal') + '</span>' +
          ((n.tags || []).length ? ', ' + (n.tags || []).map(x => '#' + esc(x)).join(' ') : '') + '</p>' +
        '<p>' + esc(n.body) + '</p>' +
        (n.url ? '<a href="' + esc(n.url) + '" target="_blank" rel="noopener">Open in Drive</a>' : '') +
      '</article>').join('')
      : '<div class="empty"><strong>' + (q ? 'No notes match' : 'No notes yet') + '</strong>' +
        (q ? 'Try another word.' : 'Tap the red button and say an idea, like "Idea: a short film about the last tram of the night."') + '</div>';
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
    const ts = cache.tasks.filter(t => t.area === area && t.status !== 'cancelled');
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
    updateSyncState();
  }

  /* ---------------- Recording ---------------- */

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const sheet = $('#sheet');
  const transcript = $('#transcript');
  const recStatus = $('#recStatus');
  const recHint = $('#recHint');
  let rec = null;
  let wantListening = false;
  let committed = '';
  let interim = '';
  let recordedAt = '';
  let recStart = 0;
  let timer = null;
  const join = (a, b) => [a, b].map(x => String(x || '').trim()).filter(Boolean).join(' ');
  const recording = () => !sheet.hidden;

  function setRecStatus(text, paused) {
    recStatus.textContent = text;
    recStatus.classList.toggle('paused', Boolean(paused));
  }

  function tick() {
    if (!wantListening) return;
    const s = Math.floor((Date.now() - recStart) / 1000);
    setRecStatus('Listening ' + Math.floor(s / 60) + ':' + pad(s % 60));
  }

  function openRecorder() {
    committed = '';
    interim = '';
    transcript.value = '';
    recordedAt = stamp(new Date());
    sheet.hidden = false;
    document.body.classList.add('recording');
    $('#recBtn').setAttribute('aria-label', 'Save recording');
    if (!SR) {
      setRecStatus('Type your note', true);
      recHint.textContent = 'Voice input is not available in this browser. Type here, or use your keyboard mic (on Windows press Win + H). Tap the red button to save.';
      transcript.focus();
      return;
    }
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
          recHint.textContent = 'Speech recognition needs a connection. Type instead; it will be sent when you are back online.';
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
    if (SR) setRecStatus(label || 'Paused. Tap here to keep talking', true);
  }

  function closeRecorder() {
    wantListening = false;
    clearInterval(timer);
    sheet.hidden = true;
    document.body.classList.remove('recording');
    $('#recBtn').setAttribute('aria-label', 'Record');
  }

  function finishRecording() {
    pauseListening('Saving');
    setTimeout(() => {               // give the recogniser a moment to deliver the last words
      const text = transcript.value.trim();
      closeRecorder();
      if (!text) { toast('Nothing recorded', 'Tap the red button and start talking.'); return; }
      enqueue({ kind: 'capture', text: text, recordedAt: recordedAt });
      if (!configured()) toast('Saved on this device', 'Connect the backend in settings to sort it into tasks and notes.');
      else if (!navigator.onLine) toast('Saved on this device', 'It will be sent when you are back online.');
    }, 450);
  }

  function cancelRecording() {
    wantListening = false;
    if (rec) { try { rec.abort(); } catch (e) { /* not running */ } }
    closeRecorder();
  }

  /* ---------------- Settings ---------------- */

  const dlg = $('#settings');

  function openSettings() {
    $('#setUrl').value = settings.url;
    $('#setToken').value = settings.token;
    $('#setLang').value = settings.lang;
    $('#testResult').textContent = '';
    $('#testResult').className = 'test-result';
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }

  function formSettings() {
    return { url: $('#setUrl').value.trim(), token: $('#setToken').value.trim(), lang: $('#setLang').value };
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

  document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => { view = b.dataset.view; render(); window.scrollTo(0, 0); }));

  $('#recBtn').addEventListener('click', () => { if (recording()) finishRecording(); else openRecorder(); });
  $('#cancelRec').addEventListener('click', cancelRecording);
  recStatus.addEventListener('click', () => { if (recording() && !wantListening && SR) { committed = transcript.value.trim(); startListening(); } });
  transcript.addEventListener('input', () => {
    if (wantListening) pauseListening();
    committed = transcript.value;
    interim = '';
  });

  $('#main').addEventListener('click', e => {
    if (e.target.closest('[data-open-settings]')) { openSettings(); return; }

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

    const note = e.target.closest('.note');
    if (note && !e.target.closest('a')) { note.classList.toggle('open'); return; }

    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('.task').dataset.id;
    const act = btn.dataset.act;
    if (act === 'toggle') { if (expanded.has(id)) expanded.delete(id); else expanded.add(id); render(); }
    else if (act === 'done') setTaskStatus(id, 'done');
    else if (act === 'reopen') setTaskStatus(id, 'open');
    else if (act === 'delete') {
      if (btn.dataset.confirm) { expanded.delete(id); setTaskStatus(id, 'cancelled'); }
      else { btn.dataset.confirm = '1'; btn.textContent = 'Tap again to delete'; }
    }
  });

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
    if (!typing && !dlg.open && (e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      openRecorder();
    }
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

  render();
  flush();
  if (new URLSearchParams(location.search).get('record') === '1') openRecorder();

  // Exposed for testing only.
  window.__va = { state: () => ({ settings, cache, queue, failed }), render, flush };
})();
