// Task lifecycle and verification: Planned -> In progress -> Pending verification -> Completed.
const db = require('./db');
const { SITE, metres, broadcast } = require('./sensors');

// Each simulated tick counts as TIME_SCALE x its real length, so the demo reaches thresholds in a minute.
// With real sensors the scale is 1 (real time). Override with the TIME_SCALE environment variable.
const SCALE = +process.env.TIME_SCALE || (process.env.SENSOR_API_URL ? 1 : 600);
const PRESENCE_RATIO = +process.env.PRESENCE_RATIO || 0.8;   // share of planned crew-hours required
const MANDATORY = ['i1', 'i3', 'i5', 'i6', 'i7'];            // must be "yes" (Annex B)
const OPTIONAL = ['i4', 'i8'];                               // "yes" or "na"

function notify(message) { // an informational event so it shows in the notification panel
  const ts = new Date().toISOString();
  const i = db.prepare("INSERT INTO events(worker_id,type,severity,message,ts) VALUES(NULL,'task','info',?,?)").run(message, ts);
  broadcast('alert', { id: Number(i.lastInsertRowid), worker_id: null, worker: null, type: 'task', severity: 'info', message, ts, ack: 0 });
}

// A task row plus its four completion conditions, for the dashboard.
function view(t) {
  let crew = [];
  try { crew = JSON.parse(t.crew || '[]'); } catch {}
  const names = crew.map(id => db.prepare('SELECT name FROM workers WHERE id=?').get(id)?.name).filter(Boolean);
  const open = t.state === 'completed' ? 0 : crew.length && t.started_at
    ? db.prepare(`SELECT COUNT(*) n FROM events WHERE ack=0 AND type!='task' AND ts>=? AND worker_id IN (${crew.map(() => '?').join(',')})`).get(t.started_at, ...crew).n
    : 0;
  const need = +((t.planned_hours || 0) * PRESENCE_RATIO).toFixed(1), have = t.presence_hours || 0;
  return { ...t, crew, crew_names: names, conditions: {
    presence: { value: +have.toFixed(1), target: need, ok: have >= need },
    equipment: t.equipment ? { value: +(t.equip_done || 0).toFixed(1), target: t.equip_hours, ok: (t.equip_done || 0) >= t.equip_hours } : null,
    safety: { open, ok: open === 0 } } };
}
const list = () => db.prepare('SELECT * FROM tasks ORDER BY id').all().map(view);
const get = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);

// Conditions 1 and 2 met -> ask the supervisor to verify.
function evaluate(id) {
  const t = get(id);
  if (!t || t.state !== 'in_progress') return;
  const c = view(t).conditions;
  if (c.presence.ok && (!c.equipment || c.equipment.ok)) {
    db.prepare("UPDATE tasks SET state='pending_verification' WHERE id=?").run(id);
    notify(`Task "${t.name}" (${t.zone || 'no zone'}) is ready for verification`);
  }
}

// Called on every sensor tick: add crew time for workers currently inside the site boundary.
function accrue(ms) {
  const dt = ms / 3.6e6 * SCALE; // hours
  for (const t of db.prepare("SELECT * FROM tasks WHERE state='in_progress'").all()) {
    let add = 0;
    for (const id of JSON.parse(t.crew || '[]')) {
      const w = db.prepare('SELECT lat,lng FROM workers WHERE id=?').get(id);
      if (w && w.lat != null && metres(SITE.lat, SITE.lng, w.lat, w.lng) <= SITE.radius) add += dt;
    }
    if (add) db.prepare('UPDATE tasks SET presence_hours=COALESCE(presence_hours,0)+? WHERE id=?').run(add, t.id);
    evaluate(t.id);
  }
  broadcast('tasks', list());
}

function clean(b) {
  const name = String(b.name || '').trim(), planned = +b.planned, hours = +b.planned_hours, eh = +b.equip_hours || 0;
  const crew = (Array.isArray(b.crew) ? b.crew : []).map(Number).filter(Number.isInteger);
  const equipment = String(b.equipment || '').trim() || null;
  if (!name) throw new Error('Task name is required');
  if (!(planned > 0) || !(hours > 0)) throw new Error('Planned quantity and planned crew-hours must be above 0');
  if (equipment && !(eh > 0)) throw new Error('Planned equipment hours are required with equipment');
  return { name, zone: String(b.zone || '').trim() || null, planned, hours, equipment, eh: equipment ? eh : 0, crew: JSON.stringify(crew) };
}

function register(app, auth, adminOnly) {
  const done = (res, id, status = 200) => { broadcast('tasks', list()); res.status(status).json(view(get(id))); };
  const fail = (res, code, msg) => res.status(code).json({ error: msg });

  app.get('/api/tasks', auth, (_q, res) => res.json(list()));

  app.post('/api/tasks', auth, (req, res) => {
    try {
      const c = clean(req.body);
      const i = db.prepare("INSERT INTO tasks(name,zone,planned,done,planned_hours,equipment,equip_hours,crew,state) VALUES(?,?,?,?,?,?,?,?,'planned')")
        .run(c.name, c.zone, c.planned, 0, c.hours, c.equipment, c.eh, c.crew);
      done(res, Number(i.lastInsertRowid), 201);
    } catch (e) { fail(res, 400, e.message); }
  });

  app.put('/api/tasks/:id', auth, (req, res) => {
    const t = get(req.params.id);
    if (!t) return fail(res, 404, 'Not found');
    if (t.state !== 'planned') return fail(res, 409, 'Only planned tasks can be edited');
    try {
      const c = clean(req.body);
      db.prepare('UPDATE tasks SET name=?,zone=?,planned=?,planned_hours=?,equipment=?,equip_hours=?,crew=? WHERE id=?')
        .run(c.name, c.zone, c.planned, c.hours, c.equipment, c.eh, c.crew, t.id);
      done(res, t.id);
    } catch (e) { fail(res, 400, e.message); }
  });

    app.delete('/api/tasks/:id', auth, adminOnly, (req, res) => {
    const t = get(req.params.id);
    if (t && t.state === 'completed') return fail(res, 409, 'Completed tasks are locked and kept as records');
    db.prepare('DELETE FROM tasks WHERE id=?').run(req.params.id);
    broadcast('tasks', list()); res.status(204).end();
  });

  app.post('/api/tasks/:id/start', auth, (req, res) => {
    const t = get(req.params.id);
    if (!t) return fail(res, 404, 'Not found');
    if (t.state !== 'planned') return fail(res, 409, 'Task has already started');
    if (JSON.parse(t.crew || '[]').length === 0) return fail(res, 400, 'Assign at least one crew member before starting');
    db.prepare("UPDATE tasks SET state='in_progress', started_at=?, presence_hours=0, equip_done=0, reject_reason=NULL WHERE id=?")
      .run(new Date().toISOString(), t.id);
    done(res, t.id);
  });

  // Equipment hours come from this call. With equipment telemetry, post here from the gateway instead.
  app.post('/api/tasks/:id/equipment', auth, (req, res) => {
    const t = get(req.params.id), h = +req.body.hours;
    if (!t) return fail(res, 404, 'Not found');
    if (t.state !== 'in_progress' || !t.equipment) return fail(res, 409, 'Task is not in progress or has no equipment');
    if (!(h > 0 && h <= 24)) return fail(res, 400, 'Hours must be between 0 and 24');
    db.prepare('UPDATE tasks SET equip_done=COALESCE(equip_done,0)+? WHERE id=?').run(h, t.id);
    evaluate(t.id);
    done(res, t.id);
  });

  // Supervisor decision: accept (all conditions + checklist) or reject (back to in progress).
  app.post('/api/tasks/:id/verify', auth, (req, res) => {
    const t = get(req.params.id), b = req.body || {};
    if (!t) return fail(res, 404, 'Not found');
    if (t.state !== 'pending_verification') return fail(res, 409, 'Task is not awaiting verification');
    if (b.decision === 'reject') {
      const reason = String(b.reason || '').trim();
      if (!reason) return fail(res, 400, 'A reason is required to reject');
      db.prepare("UPDATE tasks SET state='in_progress', presence_hours=0, equip_done=0, reject_reason=? WHERE id=?").run(reason, t.id);
      notify(`Task "${t.name}" was returned to in progress: ${reason}`);
      return done(res, t.id);
    }
    const c = b.checklist || {};
    if (!view(t).conditions.safety.ok) return fail(res, 409, 'Unresolved safety events for this crew. Acknowledge them first');
    if (!(+b.done >= t.planned)) return fail(res, 400, 'Quantity completed is below the planned quantity');
    const bad = MANDATORY.filter(k => c[k] !== 'yes').concat(OPTIONAL.filter(k => !['yes', 'na'].includes(c[k])));
    if (bad.length) return fail(res, 400, 'Checklist incomplete: every mandatory item must be Yes');
    db.prepare("UPDATE tasks SET state='completed', done=?, verified_by=?, verified_at=?, checklist=? WHERE id=?")
      .run(+b.done, req.user.username, new Date().toISOString(), JSON.stringify({ ...c, i2: 'yes' }), t.id);
    notify(`Task "${t.name}" completed and signed off by ${req.user.username}`);
    done(res, t.id);
  });
}
module.exports = { register, accrue, list };