// SiteGuard SPA: hash router, REST client, SSE live updates, Chart.js, Leaflet.
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = t => { const s = (Date.now() - new Date(t)) / 1000; return s < 60 ? 'just now' : s < 3600 ? Math.floor(s / 60) + 'm ago' : new Date(t).toLocaleString(); };
let token = localStorage.getItem('sg_token'), role = localStorage.getItem('sg_role');
let workers = [], events = [], charts = [], map, markers = {}, es, route = 'dash';
let tasks = [];

async function api(path, opt = {}) {
  const r = await fetch('/api' + path, { method: opt.method || 'GET', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: opt.body && JSON.stringify(opt.body) });
  if (r.status === 401) { logout(); throw new Error('Session expired'); }
  if (r.status === 204) return null;
  const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Request failed'); return d;
}
const toast = (msg, sev = 'warning') => { const t = document.createElement('div'); t.className = 'toast ' + sev; t.textContent = msg; $('#toasts').append(t); setTimeout(() => t.remove(), 5000); };
const mkChart = (id, type, labels, sets, opts = {}) => {
  const colors = ['#f5a524', '#5b6b7f'];
  charts.push(new Chart($('#' + id), { type, data: { labels, datasets: sets.map((s, i) => ({ ...s, backgroundColor: colors[i], borderRadius: 2 })) },
    options: { plugins: { legend: { labels: { color: '#9aa7b7' } } }, scales: { x: { ticks: { color: '#7d8b9c' }, grid: { display: false }, ...opts.x }, y: { ticks: { color: '#7d8b9c' }, grid: { color: '#252e3a' }, ...opts.y } } } }));
};

// ---------- auth ----------
$('#loginForm').onsubmit = async e => {
  e.preventDefault();
  try {
    const f = Object.fromEntries(new FormData(e.target));
    const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(f) });
    const d = await r.json(); if (!r.ok) throw new Error(d.error);
    token = d.token; role = d.role; localStorage.setItem('sg_token', token); localStorage.setItem('sg_role', role); boot();
  } catch (err) { $('#loginErr').textContent = err.message; }
};
function logout() { localStorage.removeItem('sg_token'); token = null; es?.close(); $('#shell').classList.add('hidden'); $('#login').classList.remove('hidden'); }
$('#logout').onclick = logout;
$('#bell').onclick = () => $('#panel').classList.toggle('open');
$('#closePanel').onclick = () => $('#panel').classList.remove('open');
addEventListener('keydown', e => { if (e.key === 'Escape') $('#panel').classList.remove('open'); });

// ---------- live data ----------
function connect() {
  es?.close();
  es = new EventSource('/api/stream?token=' + token);
  es.addEventListener('workers', e => { workers = JSON.parse(e.data); views[route]?.live?.(); });
  es.addEventListener('tasks', e => { tasks = JSON.parse(e.data); views[route]?.taskLive?.(); });
  es.addEventListener('alert', e => {
    const a = JSON.parse(e.data); events.unshift(a); toast(a.message, a.severity); renderNotes(); views[route]?.alerts?.();
  });
}
function renderNotes() {
  const open = events.filter(e => !e.ack);
  $('#badge').textContent = open.length;
  $('#notes').innerHTML = open.slice(0, 40).map(e => `<li class="${e.severity}"><span>${esc(e.message)}<small>${esc(e.type)} · ${ago(e.ts)}</small></span><button class="btn ghost sm" data-ack="${e.id}">Ack</button></li>`).join('') || '<li class="muted">No open alerts</li>';
}
document.addEventListener('click', async e => {
  const id = e.target.dataset.ack; if (!id) return;
  await api('/events/' + id, { method: 'PUT', body: { ack: 1 } });
  events.find(x => x.id == id).ack = 1; renderNotes(); views[route]?.alerts?.();
});
const alertRows = list => list.map(e => `<li class="${e.severity}"><span>${esc(e.message)}<small>${esc(e.type)} · ${ago(e.ts)}</small></span><button class="btn ghost sm" data-ack="${e.id}">Acknowledge</button></li>`).join('') || '<li class="muted">All clear</li>';

// ---------- views ----------
const views = {
  dash: {
    title: 'Site overview',
         async render(el) {
      const m = await api('/metrics');
      el.innerHTML = `<div class="kpis" id="kpis"></div><div class="grid">
        <section><h3>Task completion by zone</h3><canvas id="c1"></canvas></section>
        <section><h3>Equipment hours, last 7 days</h3><canvas id="c2"></canvas></section>
        <section class="wide"><h3>Open alerts</h3><ul class="list" id="al"></ul></section></div>`;
      mkChart('c1', 'bar', m.tasks.map(t => t.zone), [{ label: 'Planned', data: m.tasks.map(t => t.planned) }, { label: 'Done', data: m.tasks.map(t => t.done) }]);
      mkChart('c2', 'bar', m.equipment.map(t => t.equipment), [{ label: 'Active h', data: m.equipment.map(t => t.active) }, { label: 'Idle h', data: m.equipment.map(t => t.idle) }], { x: { stacked: true, grid: { display: false } }, y: { stacked: true } });
      this.m = m; this.live(); this.alerts();
    },
    live() {
      if (!$('#kpis')) return;
      const n = workers.length || 1, helmets = workers.filter(w => w.helmet).length;
      const done = this.m.tasks.reduce((a, t) => a + t.done, 0), plan = this.m.tasks.reduce((a, t) => a + t.planned, 0);
      const act = this.m.equipment.reduce((a, t) => a + t.active, 0), idle = this.m.equipment.reduce((a, t) => a + t.idle, 0);
      const risk = workers.filter(w => w.status !== 'safe').length, pct = Math.round(helmets / n * 100);
      $('#kpis').innerHTML = [['Workers on site', workers.length, ''], ['Helmet compliance', pct + '%', pct < 90 ? 'warn' : ''], ['Workers at risk', risk, risk ? 'bad' : ''],
        ['Task completion', Math.round(done / plan * 100) + '%', ''], ['Awaiting verification', tasks.filter(t => t.state === 'pending_verification').length, tasks.some(t => t.state === 'pending_verification') ? 'warn' : ''], ['Equipment utilisation', Math.round(act / (act + idle) * 100) + '%', '']]
        .map(k => `<div class="kpi ${k[2]}"><small>${k[0]}</small><div>${k[1]}</div></div>`).join('');
    },
    alerts() { const el = $('#al'); if (el) el.innerHTML = alertRows(events.filter(e => !e.ack).slice(0, 12)); }
  },
  workers: {
    title: 'Worker profiles',
    async render(el) { el.innerHTML = `<section><div class="row" style="margin-bottom:12px"><button class="btn" id="add">Add worker</button></div><div class="tbl"><table><thead><tr><th>Worker</th><th>Role / zone</th><th>Device</th><th>Helmet</th><th>HR</th><th>Position</th><th>Status</th><th>Updated</th><th></th></tr></thead><tbody id="rows"></tbody></table></div></section>`;
      $('#add').onclick = () => this.edit(); this.live(); },
    live() {
      const b = $('#rows'); if (!b) return;
      b.innerHTML = workers.map(w => `<tr><td>${esc(w.name)}<br><span class="muted">${esc(w.phone)}</span></td><td>${esc(w.role)}<br><span class="muted">${esc(w.zone)}</span></td><td class="m">${esc(w.device_id)}</td>
        <td class="${w.helmet ? 'safe' : 'warning'}">${w.helmet ? 'ON' : 'OFF'}</td><td class="m">${w.hr} bpm</td><td class="m">${w.lat?.toFixed(5)}, ${w.lng?.toFixed(5)}</td>
        <td><span class="pill ${w.status}">${w.status}</span></td><td class="m">${ago(w.updated_at)}</td>
        <td><button class="btn ghost sm" data-edit="${w.id}">Edit</button> ${role === 'admin' ? `<button class="btn ghost sm" data-del="${w.id}">Delete</button>` : ''}</td></tr>`).join('');
      b.querySelectorAll('[data-edit]').forEach(x => x.onclick = () => this.edit(workers.find(w => w.id == x.dataset.edit)));
      b.querySelectorAll('[data-del]').forEach(x => x.onclick = async () => { if (confirm('Delete this worker and their events?')) { await api('/workers/' + x.dataset.del, { method: 'DELETE' }); workers = workers.filter(w => w.id != x.dataset.del); this.live(); } });
    },
    edit(w = {}) {
      const f = $('#dlgForm');
      f.innerHTML = `<h3>${w.id ? 'Edit' : 'New'} worker</h3>` + [['name', 'Full name'], ['role', 'Role'], ['zone', 'Zone'], ['phone', 'Phone'], ['device_id', 'Helmet device ID']].map(([k, l]) => `<label>${l}<input name="${k}" value="${esc(w[k])}" ${k === 'name' ? 'required' : ''}></label>`).join('') + `<p class="err" id="fe"></p><div class="row"><button type="button" class="btn ghost" id="cx">Cancel</button><button class="btn">Save</button></div>`;
      $('#cx').onclick = () => $('#dlg').close();
      f.onsubmit = async e => { e.preventDefault();
        try { const body = Object.fromEntries(new FormData(f)); const r = await api(w.id ? '/workers/' + w.id : '/workers', { method: w.id ? 'PUT' : 'POST', body });
          const i = workers.findIndex(x => x.id === r.id); i < 0 ? workers.push(r) : workers[i] = { ...workers[i], ...r }; $('#dlg').close(); this.live(); }
        catch (err) { $('#fe').textContent = err.message; } };
      $('#dlg').showModal();
    }
  },
    map: {
    title: 'Live tracking',
    async render(el) {
      const { site } = await api('/metrics');
      this.site = { ...site }; markers = {};
      el.innerHTML = `<div class="row" style="justify-content:flex-start;flex-wrap:wrap;align-items:center;margin-bottom:12px">
        <input id="q" placeholder="Search an address or place" style="min-width:260px">
        <button class="btn ghost" id="go">Search</button>
        <label style="grid-auto-flow:column;align-items:center;gap:8px">Radius (m)<input id="rad" type="number" min="20" max="5000" value="${site.radius}" style="width:90px"></label>
        <button class="btn" id="save">Save site area</button>
        <span class="muted" id="hint">Click the map to move the site centre.</span></div><div id="map"></div>`;
      map = L.map('map').setView([site.lat, site.lng], 17);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
      this.ring = L.circle([site.lat, site.lng], { radius: site.radius, color: '#f5a524', weight: 2, dashArray: '6 6', fillOpacity: .05 }).addTo(map);
      const legend = L.control({ position: 'bottomright' });
      legend.onAdd = () => {
        const d = L.DomUtil.create('div', 'legend'); d.id = 'legend';
        L.DomEvent.disableClickPropagation(d); // clicking the legend must not move the site centre
        return d;
      };
      legend.addTo(map);
      map.on('click', e => { this.site.lat = e.latlng.lat; this.site.lng = e.latlng.lng; this.ring.setLatLng(e.latlng); });
      $('#rad').oninput = e => { this.site.radius = +e.target.value || 20; this.ring.setRadius(this.site.radius); };
      $('#go').onclick = () => this.search();
      $('#q').onkeydown = e => { if (e.key === 'Enter') this.search(); };
      $('#save').onclick = async () => {
        try { this.site = { ...(await api('/site', { method: 'PUT', body: this.site })) }; $('#hint').textContent = 'Saved. Geofence updated.'; }
        catch (err) { $('#hint').textContent = err.message; }
      };
      this.live();
    },
    async search() {
      const q = $('#q').value.trim(); if (!q) return;
      try {
        const r = await (await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q))).json();
        if (!r.length) { $('#hint').textContent = 'No match found.'; return; }
        const ll = L.latLng(+r[0].lat, +r[0].lon);
        this.site.lat = ll.lat; this.site.lng = ll.lng; this.ring.setLatLng(ll); map.setView(ll, 17);
        $('#hint').textContent = 'Found. Adjust the radius if needed, then Save.';
      } catch { $('#hint').textContent = 'Search failed. Click the map instead.'; }
    },
    live() {
      if (!map || !$('#map')) return;
      const col = { safe: '#3fb67a', warning: '#f5a524', critical: '#ef4b4b' };
      workers.forEach(w => {
        if (w.lat == null) return;
        const m = markers[w.id] ??= L.circleMarker([w.lat, w.lng], { radius: 9, weight: 2, fillOpacity: .85 }).addTo(map);
        m.setLatLng([w.lat, w.lng]).setStyle({ color: col[w.status], fillColor: col[w.status] }).bindTooltip(`${esc(w.name)} · ${esc(w.zone)}<br>HR ${w.hr} · helmet ${w.helmet ? 'on' : 'off'}`);
      });
      const lg = $('#legend');
      if (lg) {
        const n = s => workers.filter(w => w.status === s).length;
        lg.innerHTML = `<b>Legend</b>
          <div><i style="background:#3fb67a"></i>Safe<em>${n('safe')}</em></div>
          <div><i style="background:#f5a524"></i>Warning<em>${n('warning')}</em></div>
          <div><i style="background:#ef4b4b"></i>Critical<em>${n('critical')}</em></div>
          <div><i class="ring"></i>Site boundary</div>
          <small>Warning: helmet off, outside the site area, or high heart rate. Critical: fall detected.</small>`;
      }
    }
  },
  events: {
    title: 'Event log',
    async render(el) {
      events = await api('/events?limit=200'); renderNotes();
      el.innerHTML = `<section><div class="tbl"><table><thead><tr><th>Time</th><th>Worker</th><th>Type</th><th>Severity</th><th>Message</th><th></th></tr></thead><tbody id="ev"></tbody></table></div></section>`; this.alerts();
    },
    alerts() {
      const b = $('#ev'); if (!b) return;
      b.innerHTML = events.map(e => `<tr><td class="m">${ago(e.ts)}</td><td>${esc(e.worker)}</td><td class="m">${esc(e.type)}</td><td class="${e.severity}">${esc(e.severity)}</td><td>${esc(e.message)}</td>
        <td>${e.ack ? '<span class="muted">acked</span>' : `<button class="btn ghost sm" data-ack="${e.id}">Ack</button>`} ${role === 'admin' ? `<button class="btn ghost sm" data-rm="${e.id}">Delete</button>` : ''}</td></tr>`).join('');
      b.querySelectorAll('[data-rm]').forEach(x => x.onclick = async () => { await api('/events/' + x.dataset.rm, { method: 'DELETE' }); events = events.filter(v => v.id != x.dataset.rm); renderNotes(); this.alerts(); });
    }
  }
};

// ---------- task verification ----------
const ST = { planned: 'Planned', in_progress: 'In progress', pending_verification: 'Pending verification', completed: 'Completed' };
const ORDER = ['pending_verification', 'in_progress', 'planned', 'completed'];
// Annex B checklist items; the third value marks mandatory items.
const CHECK = [['i1', 'Work matches the plan, drawing or specification', 1], ['i3', 'Assigned workers were present (time-in-zone evidence reviewed)', 1],
  ['i4', 'Assigned equipment ran for the planned hours (log reviewed)', 0], ['i5', 'No unresolved safety events for the crew', 1],
  ['i6', 'Work area is clean, tools and materials removed', 1], ['i7', 'Barriers, guards and signs restored or removed as required', 1],
  ['i8', 'Defects found were corrected and re-inspected', 0]];

views.dash.taskLive = function () { this.live(); };

views.tasks = {
  title: 'Task verification',
  async render(el) {
    tasks = await api('/tasks');
    el.innerHTML = `<div class="row" style="justify-content:flex-start;align-items:center;margin-bottom:12px"><button class="btn" id="addt">New task</button><span class="muted">A task moves to Pending verification when crew presence and equipment hours are met.</span></div>
      <div class="tcards" id="tcards"></div>
      <div class="sect"><h3>Completed tasks</h3><span class="muted">Locked after supervisor sign-off. Their records are kept and no longer change.</span></div>
      <div class="tcards" id="tdone"></div>`;
    $('#addt').onclick = () => this.edit();
    $('#tcards').onclick = e => this.click(e);
    $('#tdone').onclick = e => this.click(e);
    this.taskLive();
  },
  taskLive() {
    const box = $('#tcards'), done = $('#tdone'); if (!box || !done) return;
    const active = tasks.filter(t => t.state !== 'completed').sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state));
    const finished = tasks.filter(t => t.state === 'completed').sort((a, b) => new Date(b.verified_at) - new Date(a.verified_at));
    box.innerHTML = active.map(t => this.card(t)).join('') || '<p class="muted">No active tasks.</p>';
    done.innerHTML = finished.map(t => this.card(t)).join('') || '<p class="muted">No completed tasks yet.</p>';
  },
  card(t) {
    const c = t.conditions, locked = t.state === 'completed';
    const bar = (k, label, unit) => !k ? '' : `<div class="cond ${k.ok ? 'ok' : ''}"><span>${label}</span><div class="bar"><i style="width:${Math.min(100, k.target ? k.value / k.target * 100 : 100)}%"></i></div><em>${k.value} / ${k.target} ${unit}</em></div>`;
    const body = t.state === 'planned'
      ? `<p class="muted">Target: ${c.presence.target} crew-hours on site${t.equipment ? ', ' + t.equip_hours + ' h ' + esc(t.equipment) : ''}.</p>`
      : bar(c.presence, 'Crew presence', 'h') + bar(c.equipment, 'Equipment', 'h') +
        `<div class="cond ${c.safety.ok ? 'ok' : 'bad'}"><span>Safety clearance</span><em>${locked ? 'Cleared at sign-off' : c.safety.ok ? 'No open events' : c.safety.open + ' unacknowledged'}</em></div>` +
        `<div class="cond ${locked ? 'ok' : ''}"><span>Supervisor sign-off</span><em>${locked ? esc(t.verified_by) + ', ' + ago(t.verified_at) : 'Pending'}</em></div>`;
    const btn = {
      planned: `<button class="btn sm" data-a="start" data-id="${t.id}">Start</button> <button class="btn ghost sm" data-a="edit" data-id="${t.id}">Edit</button>`,
      in_progress: t.equipment ? `<button class="btn ghost sm" data-a="equip" data-id="${t.id}">Log equipment hours</button>` : '',
      pending_verification: `<button class="btn" data-a="verify" data-id="${t.id}">Verify task</button>`,
      completed: `<span class="lock">Locked</span> <button class="btn ghost sm" data-a="record" data-id="${t.id}">View record</button>` }[t.state];
    return `<article class="task ${locked ? 'locked' : ''}"><div class="th"><h4>${esc(t.name)}</h4><span class="pill st-${t.state}">${ST[t.state]}</span></div>
      <p class="muted">${esc(t.zone)} · ${t.planned} units · crew: ${esc(t.crew_names.join(', ') || 'none')}</p>${body}
      ${t.reject_reason && t.state === 'in_progress' ? `<p class="warning">Returned: ${esc(t.reject_reason)}</p>` : ''}
      <div class="row" style="justify-content:flex-start">${btn}${role === 'admin' && !locked ? ` <button class="btn ghost sm" data-a="del" data-id="${t.id}">Delete</button>` : ''}</div></article>`;
  },
  async click(e) {
    const b = e.target.closest('[data-a]'); if (!b) return;
    const t = tasks.find(x => x.id == b.dataset.id), a = b.dataset.a;
    try {
      if (a === 'edit') return this.edit(t);
      if (a === 'equip') return this.equip(t);
      if (a === 'verify') return this.verify(t);
      if (a === 'record') return this.record(t);
      if (a === 'start') await api('/tasks/' + t.id + '/start', { method: 'POST' });
      if (a === 'del') { if (!confirm('Delete this task?')) return; await api('/tasks/' + t.id, { method: 'DELETE' }); }
      tasks = await api('/tasks'); this.taskLive();
    } catch (err) { toast(err.message); }
  },
  edit(t = {}) {
    const f = $('#dlgForm'), crew = t.crew || [];
    const field = (k, l, type = 'text', req = false) => `<label>${l}<input name="${k}" type="${type}" ${type === 'number' ? 'min="0" step="any"' : ''} value="${esc(t[k])}" ${req ? 'required' : ''}></label>`;
    f.innerHTML = `<h3>${t.id ? 'Edit' : 'New'} task</h3>` + field('name', 'Task name', 'text', true) + field('zone', 'Zone') + field('planned', 'Planned quantity (units)', 'number', true) +
      field('planned_hours', 'Planned crew-hours', 'number', true) + field('equipment', 'Equipment (optional)') + field('equip_hours', 'Planned equipment hours', 'number') +
      `<label>Crew</label><div class="crew">${workers.map(w => `<label class="chk"><input type="checkbox" name="crew" value="${w.id}" ${crew.includes(w.id) ? 'checked' : ''}> ${esc(w.name)}</label>`).join('')}</div>
      <p class="err" id="fe"></p><div class="row"><button type="button" class="btn ghost" id="cx">Cancel</button><button class="btn">Save</button></div>`;
    $('#cx').onclick = () => $('#dlg').close();
    f.onsubmit = async ev => {
      ev.preventDefault();
      const fd = new FormData(f), body = Object.fromEntries(fd); body.crew = fd.getAll('crew').map(Number);
      try { await api(t.id ? '/tasks/' + t.id : '/tasks', { method: t.id ? 'PUT' : 'POST', body }); tasks = await api('/tasks'); $('#dlg').close(); this.taskLive(); }
      catch (err) { $('#fe').textContent = err.message; }
    };
    $('#dlg').showModal();
  },
  equip(t) {
    const f = $('#dlgForm');
    f.innerHTML = `<h3>Log equipment hours</h3><p class="muted">${esc(t.equipment)}: ${t.conditions.equipment.value} of ${t.equip_hours} h logged.</p>
      <label>Hours to add<input name="hours" type="number" min="0.1" max="24" step="any" required></label><p class="err" id="fe"></p>
      <div class="row"><button type="button" class="btn ghost" id="cx">Cancel</button><button class="btn">Add</button></div>`;
    $('#cx').onclick = () => $('#dlg').close();
    f.onsubmit = async ev => {
      ev.preventDefault();
      try { await api('/tasks/' + t.id + '/equipment', { method: 'POST', body: { hours: +new FormData(f).get('hours') } }); tasks = await api('/tasks'); $('#dlg').close(); this.taskLive(); }
      catch (err) { $('#fe').textContent = err.message; }
    };
    $('#dlg').showModal();
  },
  verify(t) {
    const f = $('#dlgForm'), c = t.conditions;
    const row = ([k, label, must]) => `<label>${label}<select name="${k}" ${must ? 'required' : ''}>${must ? '<option value="">Select</option><option>yes</option><option>no</option>' : '<option>na</option><option>yes</option><option>no</option>'}</select></label>`;
    f.innerHTML = `<h3>Verify: ${esc(t.name)}</h3>
      <p class="muted">Evidence: ${c.presence.value} h crew presence (target ${c.presence.target})${c.equipment ? ', ' + c.equipment.value + ' h equipment' : ''}. Safety: ${c.safety.ok ? 'clear' : '<span class="critical">' + c.safety.open + ' unacknowledged event(s); acknowledge them first</span>'}.</p>
      <label>Quantity completed (planned ${t.planned})<input name="done" type="number" min="0" step="any" value="${t.planned}" required></label>` +
      CHECK.map(row).join('') + `<label>Reason (required to reject)<input name="reason"></label><p class="err" id="fe"></p>
      <div class="row"><button type="button" class="btn ghost" id="cx">Cancel</button><button type="button" class="btn ghost" id="rej">Reject</button><button class="btn">Accept as completed</button></div>`;
    const send = async decision => {
      const fd = new FormData(f), checklist = {}; CHECK.forEach(([k]) => checklist[k] = fd.get(k));
      try {
        await api('/tasks/' + t.id + '/verify', { method: 'POST', body: { decision, done: +fd.get('done'), checklist, reason: fd.get('reason') } });
        tasks = await api('/tasks'); $('#dlg').close(); this.taskLive();
        toast(decision === 'accept' ? 'Task completed and signed off' : 'Task returned to in progress', 'info');
      } catch (err) { $('#fe').textContent = err.message; }
    };
    $('#cx').onclick = () => $('#dlg').close();
    $('#rej').onclick = () => send('reject');
    f.onsubmit = ev => { ev.preventDefault(); send('accept'); };
    $('#dlg').showModal();
  },
  // Read-only sign-off record of a completed task; nothing here can be edited.
  record(t) {
    let c = {}; try { c = JSON.parse(t.checklist || '{}'); } catch {}
    const ans = k => ({ yes: 'Yes', no: 'No', na: 'N/A' }[c[k]] || '-');
    const f = $('#dlgForm');
    f.innerHTML = `<h3>${esc(t.name)}: sign-off record</h3>
      <p class="muted">${esc(t.zone)} · crew: ${esc(t.crew_names.join(', '))}<br>Signed off by ${esc(t.verified_by)}, ${new Date(t.verified_at).toLocaleString()}</p>
      <p>Quantity completed: <b>${t.done}</b> of ${t.planned} planned<br>Crew presence: ${t.conditions.presence.value} h (target ${t.conditions.presence.target})
      ${t.equipment ? `<br>Equipment: ${t.conditions.equipment.value} h of ${t.equip_hours} h` : ''}<br>Safety clearance: cleared at sign-off</p>
      <div class="tbl"><table><tbody>${CHECK.map(([k, l]) => `<tr><td>${l}</td><td class="m">${ans(k)}</td></tr>`).join('')}</tbody></table></div>
      <p class="muted">This record is locked.</p><div class="row"><button type="button" class="btn" id="cx">Close</button></div>`;
    $('#cx').onclick = () => $('#dlg').close();
    f.onsubmit = e => { e.preventDefault(); $('#dlg').close(); };
    $('#dlg').showModal();
  }
};
async function navigate() {
  route = views[location.hash.slice(1)] ? location.hash.slice(1) : 'dash';
  charts.forEach(c => c.destroy()); charts = []; map?.remove(); map = null;
  document.querySelectorAll('#nav a').forEach(a => a.classList.toggle('on', a.hash === '#' + route));
  $('#title').textContent = views[route].title;
  const el = $('#view'); el.innerHTML = '';
  try { await views[route].render(el); } catch (e) { el.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}
async function boot() {
  if (!token) { $('#login').classList.remove('hidden'); return; }
  $('#login').classList.add('hidden'); $('#shell').classList.remove('hidden');
  try { events = await api('/events?limit=200'); } catch { return; }
  renderNotes(); connect(); navigate();
}
addEventListener('hashchange', navigate);
boot();
