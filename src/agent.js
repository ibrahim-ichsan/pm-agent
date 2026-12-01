// The conversation logic: commands, capture (Table A), buttons and confirmations (Table D).
// Every outside service is injected, so tests run against fakes.
import { parts, pretty, addDays, readDate, mondayOf, weekdayOf } from './dates.js';
import { PARSE_PROMPT, normaliseIntent, parseCommand, detectLang, bestMatches, localIntent, quickAppUpdates, resolveApp, isQuestion } from './parse.js';
import { STAGES } from './notion.js';
import { explain } from './explain.js';
import { usageNote } from './llm.js';
import { buildDigest, buildReview, parsePlan, agreedPlan, appsNeedingAttention } from './digest.js';
import { readCalendars } from './calendar.js';
import { docxText } from './docx.js';
import { createNetworking, followUpLines } from './network.js';
import { createCareer } from './career.js';
import { createOps, ACK, EXPIRY_MS } from './ops.js';
import { candidates, blockedInfo, wouldCycle, readRelation, readWaitingAnswer } from './relations.js';
import { createPlanner } from './dayplan.js';
import { planKey, parsePlanJSON, emptyPlan, nextRev } from './planner.js';
import { createIntake, parseReport, looksLikeReport, readCorrection, rememberSource } from './intake.js';
import { createTravel } from './travel.js';
import { createHandoff } from './handoff.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// In-memory buttons that change something. They expire after 10 minutes.
const WRITE_BUTTONS = new Set(['apply_date', 'delete', 'delete_event_yes', 'create_event', 'edit_event', 'plan_to_cal', 'career_apply', 'road_done', 'make_task', 'create_anyway']);
const UNDO_MS = 10 * 60 * 1000;
const FOLLOW_UP_DAYS = { Applied: 14, 'Online test': 7, Interview: 7, Wishlist: null, Offer: 3, Rejected: null, Withdrawn: null };

export function createAgent({ cfg, store, cal, llm, tg, clock = () => new Date(), log = console }) {
  const actions = new Map(); // short id -> { action, at }
  const pending = new Map(); // bot message id -> what a reply to it means
  let seq = 0;
  let lastFailed = null;
  let langMode = null; // 'auto' | 'en' | 'id'
  let lastLang = 'en';

  const now = () => parts(clock());
  const chat = () => cfg.ownerId;

  async function mode() {
    if (langMode) return langMode;
    try { langMode = (await store.getState('lang')) || 'auto'; } catch { langMode = 'auto'; }
    return langMode;
  }
  async function langFor(text) {
    const m = await mode();
    lastLang = m === 'auto' ? (text ? detectLang(text) : lastLang) : m;
    return lastLang;
  }
  const T = (en, id) => (lastLang === 'id' ? id : en);

  function act(action) {
    const id = (++seq).toString(36);
    actions.set(id, { action, at: clock().getTime() });
    if (actions.size > 500) actions.delete(actions.keys().next().value);
    return id;
  }
  const btn = (text, action) => ({ text, data: act(action) });
  async function say(text, { buttons = [], rawButtons = [], forceReply = false, then } = {}) {
    const rows = [...rawButtons, ...buttons].map((b) => [b]);
    const msg = await tg.send(chat(), text, { buttons: rows, forceReply });
    if (then && msg) pending.set(msg.message_id, then);
    return msg;
  }
  async function fail(err, ctx) { log.error?.(err); await say(explain(err, lastLang, ctx)); }
  const net = createNetworking({ cfg, store, llm, say, btn, T, esc, now, fail });
  const career = createCareer({ cfg, store, say, btn, T, esc, now, fail, gather: (...a) => gather(...a) });
  const flags = cfg.flags || {};
  const newOpId = () => `op-${clock().getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const executors = buildExecutors();
  const ops = createOps({ store, say, T, esc, clock, log, executors, isoDay: () => now().date });
  const ctx = { cfg: { ...cfg, flags }, store, cal, llm, say, btn, T, esc, now, fail, ops, clock, log, newOpId, download: (id) => tg.download(id) };
  const planner = createPlanner(ctx);
  const intake = createIntake(ctx);
  const travel = createTravel(ctx);
  const handoffs = createHandoff(ctx);
  let relationsReady = null; // null: not checked yet
  async function relationSchemaOk() {
    if (relationsReady !== null) return relationsReady;
    try { const names = await store.schema('tasks'); relationsReady = ['Blocked by', 'Related tasks', 'Waiting on', 'PM operation ID'].filter((x) => !names.includes(x)); }
    catch { return []; }
    return relationsReady;
  }
  async function needSchema() {
    const missingFields = await relationSchemaOk();
    if (!missingFields.length) return false;
    await say(T(`Task relationships are off: the Tasks database is missing ${missingFields.join(', ')}. Add those properties (relation to Tasks / text) and try again. Everything else still works.`, `Relasi task lagi mati: database Tasks belum punya ${missingFields.join(', ')}. Tambahin properti itu (relation ke Tasks / text) terus coba lagi. Yang lain tetep jalan.`));
    return true;
  }

  // ---------- the write operations a confirmed proposal may run (AG-06)
  function buildExecutors() {
    const sameVal = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    const loadPlan = async (key, date) => parsePlanJSON(await store.getState(key), date) || emptyPlan(date);
    const savePlan = (key, plan) => store.setState(key, JSON.stringify(plan), { expires: addDays(plan.date, 30) });
    const resolve = (x, refs) => (x && typeof x === 'object' ? refs[x.ref] : x);
    return {
      stage: {
        async check(op) { const a = await store.getApp(op.id); return !a || a.stage !== op.from ? { stale: true, current: a } : {}; },
        async run(op) { const a = await store.updateApp(op.id, op.patch); return { text: `${esc(a.title)}: ${op.from} → ${a.stage}${a.followUp ? T(`, follow-up ${pretty(a.followUp)}`, `, follow-up ${pretty(a.followUp)}`) : ''}` }; },
      },
      task_update: {
        async check(op) {
          const t = await store.getTask(op.id);
          if (!t) return { stale: true, current: null };
          for (const [k, v] of Object.entries(op.before || {})) if (!sameVal(t[k] ?? (Array.isArray(v) ? [] : ''), v)) return { stale: true, current: t };
          return {};
        },
        async run(op) { await store.updateTask(op.id, op.patch); return { text: op.doneText || `${esc(op.title)}: ${Object.keys(op.patch).map((k) => (k === 'status' ? `Status → ${op.patch.status}` : k === 'waitingOn' ? `Waiting on → ${op.patch.waitingOn || T('cleared', 'dikosongin')}` : k === 'details' ? T('Details updated', 'Details keupdate') : k)).join(', ')}` }; },
      },
      task_create: {
        async run(op, refs) {
          const r = await createWithMarker(op.fields, op.opId);
          if (r.uncertain) return r;
          refs[op.ref] = r.task.id;
          return { text: T(`New task "${esc(r.task.title)}"${r.recovered ? ' (found after a lost response)' : ''}`, `Task baru "${esc(r.task.title)}"${r.recovered ? ' (ketemu setelah respons hilang)' : ''}`) };
        },
      },
      link: {
        async check(op) { if (typeof op.id === 'object') return {}; const t = await store.getTask(op.id); return !t || !sameVal(t[op.field] || [], op.before || []) ? { stale: true, current: t } : {}; },
        async run(op, refs) {
          const id = resolve(op.id, refs);
          const t = await store.getTask(id);
          const add = op.add.map((x) => resolve(x, refs)).filter(Boolean);
          const next = [...new Set([...(t?.[op.field] || []), ...add])];
          await store.updateTask(id, { [op.field]: next });
          return { text: op.doneText || op.title };
        },
      },
      plan_save: {
        async check(op) { const cur = parsePlanJSON(await store.getState(op.key), op.date); return (cur ? cur.rev : null) !== op.beforeRev ? { stale: true } : {}; },
        async run(op) { await savePlan(op.key, op.value); return { text: op.title }; },
      },
      plan_obs: {
        async run(op, refs) {
          const plan = await loadPlan(op.key, op.date);
          const obs = op.obs.map((o) => ({ ...o, id: resolve(o.id, refs) })).filter((o) => o.id);
          const items = [...plan.items];
          for (const o of obs) if (!items.some((x) => x.id === o.id)) items.push({ id: o.id, title: '', group: o.group || '' });
          await savePlan(op.key, nextRev({ ...plan, items, obs: [...(plan.obs || []), ...obs] }, 'report', now().date));
          return { text: op.title };
        },
      },
      plan_add: {
        async run(op, refs) {
          const plan = await loadPlan(op.key, op.date);
          const items = [...plan.items];
          for (const x of op.ids) { const id = resolve(x, refs); if (id && !items.some((y) => y.id === id)) items.push({ id, title: '' }); }
          await savePlan(op.key, nextRev({ ...plan, items }, 'add', now().date));
          return { text: op.title };
        },
      },
      plan_link: {
        async run(op, refs) {
          const plan = await loadPlan(op.key, op.date);
          const blocks = (plan.blocks || []).map((b) => (refs[`ev:${b.id}`] ? { ...b, eventId: refs[`ev:${b.id}`] } : b));
          await savePlan(op.key, { ...plan, blocks });
          return { text: op.title };
        },
      },
      cal_create: {
        async run(op, refs) { const ev = await cal.create(op.calendarId, op.ev); refs[op.ref] = ev.id; return { text: op.title }; },
      },
      state_put: {
        async run(op) { await store.setState(op.key, JSON.stringify(op.value), { expires: op.expires }); return { text: op.title }; },
      },
      choose: {
        stage: async (p, c) => { const a = await store.getApp(p.ops[0].id); return a ? stageSpec(a, c.value) : null; },
        intake: async (p) => intake.chooseTasksOnly(p),
      },
      refresh: {
        stage: async (p, stale) => {
          const a = stale[0].r.current;
          if (!a) { await say(T('That application is gone from Notion. Nothing changed.', 'Lamaran itu udah nggak ada di Notion. Nggak ada yang berubah.')); return null; }
          if (a.stage === p.ops[0].to) { await say(T(`"${esc(a.title)}" is already ${a.stage}. No change needed.`, `"${esc(a.title)}" udah ${a.stage}. Nggak perlu diubah.`)); return null; }
          const spec = stageSpec(a, p.ops[0].to);
          spec.text = T(`The record changed since the preview: it is now ${a.stage}.

`, `Datanya berubah sejak preview: sekarang ${a.stage}.

`) + spec.text;
          return spec;
        },
      },
      after: {
        stage: async (p, refs, r) => {
          const to = p.ops[0]?.to;
          if (r.ok.length && ['Interview', 'Online test'].includes(to)) {
            const a = await store.getApp(p.ops[0].id).catch(() => null);
            if (a) return { buttons: [btn(T('Create a prep task', 'Bikin task prep'), { type: 'make_task', title: `Prepare ${a.company || a.title} ${to.toLowerCase()}`, due: a.due })] };
          }
          return {};
        },
        intake: async (p, refs, r) => {
          if (r.ok.length) {
            const summary = T(`${r.ok.length} change(s) on ${pretty(now().date)}`, `${r.ok.length} perubahan tanggal ${pretty(now().date)}`);
            for (const src of [p.meta?.source, p.meta?.fp]) if (src) await rememberSource(store, src, summary, now().date).catch(() => {});
          }
          return {};
        },
      },
    };
  }

  // Creates a Task with a stable operation marker. A lost response is checked against the marker before anything
  // is retried; if Notion has no such page yet, the outcome stays uncertain and nothing is created again.
  async function createWithMarker(fields, opId = newOpId()) {
    try { return { task: await store.createTask({ ...fields, opId }) }; }
    catch (e) {
      if (!(e.status === 0 || e.status >= 500 || e.name === 'TimeoutError')) throw e;
      const found = await store.findTaskByOp(opId).catch(() => null);
      if (found) return { task: found, recovered: true };
      return { uncertain: true, opId, title: fields.title, text: T(`Notion did not answer when I created "${esc(fields.title)}". It may or may not have saved it; I checked and found nothing yet (Notion can be a few seconds behind). I will not create it again blindly: tap Check again, or /retry.`, `Notion nggak ngasih jawaban pas gue bikin "${esc(fields.title)}". Bisa jadi udah kesimpen, bisa jadi belum; gue cek dan belum ketemu (Notion kadang telat beberapa detik). Gue nggak bakal bikin ulang asal-asalan: tap Cek lagi, atau /retry.`) };
    }
  }

  // ---------- entry points
  async function handleUpdate(u) {
    try { await route(u); }
    catch (e) { log.error?.(e); try { await say(explain(e, lastLang)); } catch { /* Telegram itself is down */ } }
  }
  async function route(u) {
    const from = u.message?.from || u.callback_query?.from;
    if (!from) return;
    if (from.id !== cfg.ownerId) { log.warn?.(`ignored message from user ${from.id}`); return; } // AG-06
    if (u.callback_query) return handleCallback(u.callback_query);
    const m = u.message;
    const text = (m.text || m.caption || '').trim();
    await langFor(text);
    const replyTo = m.reply_to_message?.message_id;
    if (replyTo && pending.has(replyTo)) { const p = pending.get(replyTo); pending.delete(replyTo); return handleReply(p, m, text); }
    // Screenshots of a task list or schedule (AG-13): reviewed before anything is saved.
    const photo = m.photo ? m.photo[m.photo.length - 1] : m.document && /^image\/(jpeg|png|webp)$/i.test(m.document.mime_type || '') ? m.document : null;
    if (photo) return /\b(task|tugas|list|jadwal|schedule|report|laporan|progress|plan|import|extract)\b/i.test(text) ? intake.image(photo, { source: `msg${m.message_id}`, caption: text }) : say(T('Extract tasks from this screenshot? I will show every line for review before saving anything.', 'Ambil task dari screenshot ini? Semua baris gue tampilin dulu buat dicek sebelum disimpen.'), { buttons: [btn(T('Yes, read the tasks', 'Ya, baca task-nya'), { type: 'img_read', photo: { file_id: photo.file_id, file_size: photo.file_size, mime_type: photo.mime_type }, source: `msg${m.message_id}` }), btn(T('No', 'Nggak'), { type: 'cancel_plain' })] });
    if (m.document) return offerDoc(m.document, text);
    if (!text) return;
    tg.typing?.(chat());
    const c = parseCommand(text);
    if (c) return handleCommand(c.cmd, c.arg);
    const lm = text.match(/^(?:please\s+)?(?:reply|answer|talk|speak)\s+in\s+(english|indonesian|bahasa)|^(?:pake|pakai|ganti)\s+bahasa\s+(inggris|indo(?:nesia)?)/i);
    if (lm) return setLang(/english|inggris/i.test(lm[0]) ? 'en' : 'id');
    // Typed "yes" never confirms (AG-06): it points at the button.
    if (ACK.test(text)) { const p = await ops.active(); if (p) return say(T(`Tap "${esc(p.yes)}" to confirm. Typed text never confirms a change.`, `Tap "${esc(p.yes)}" buat konfirmasi. Ketikan nggak pernah dianggap konfirmasi.`)); }
    // Corrections to a pending import review ("skip 3", "4 new", "2/1 = 30 nov").
    if (readCorrection(text) && await intake.correct(text) !== false) return;
    // A reply about the last /career list ("urgent 1 and 2 rejected, important all waiting") updates those rows, not a new task.
    if (await career.refer(text) !== false) return;
    // Networking shortcuts in plain words: "met Aoife at BNY ..." logs it, "what should I ask at BNY" shows the prep.
    const ask = text.match(/^(?:what (?:should|do|can) i ask|what to ask|apa (?:yang|yg) (?:mesti|harus|perlu|bisa) (?:gw|gue|aku|saya) tanya(?:in)?|prep(?:are)? (?:for|buat))\b[\s,:]*(?:at|di|for|buat|ke|to)?\s*([\s\S]*)$/i);
    if (ask) return net.prep(ask[1].replace(/[?.!]+$/, '').replace(/\b(tomorrow|besok|today|hari ini|tonight|nanti)\b/gi, '').trim());
    if (/^(?:i\s+)?(?:just\s+)?met\s|^(?:abis|barusan|tadi)?\s*ketemu\s/i.test(text)) return net.log(text);
    if (await special(text, m)) return;
    // A question is answered, never filed (AG-01).
    if (isQuestion(text)) return answerQuestion(text);
    return capture(text);
  }

  // ---------- plain-language entry points added in v0.4, all rule-based
  async function special(text, m) {
    const n = now();
    // Daily plan (AG-12) and recap (AG-07).
    const planDay = text.match(/^(?:bantu(?:in)?\s+(?:gw\s+|gue\s+)?)?(?:plan(?:ning)?|rencana(?:in)?|atur)\s+(hari ini|today|my day|besok|tomorrow)\b|^plan my day$|^bantu plan\b/i);
    const isRecap = /^(?:recap|rekap)(?:\s+(?:today|hari ini))?[.!]?$/i.test(text);
    const carry = /^(?:move|pindahin|geser|bawa)\s+(?:the\s+)?(?:unfinished|yang belum(?: kelar| selesai)?|sisanya|sisa)\s+(?:ones?\s+)?(?:to|ke)\s+(?:tomorrow|besok)/i.test(text);
    const removeM = text.match(/^(?:remove|hapus|buang|keluarin|drop)\s+(?:no\.?\s*|nomor\s*|#)?(\d+)\s+(?:from|dari)\s+(?:the\s+)?(?:plan|checklist)/i);
    const arrange = /^(?:arrange|atur|bikin(?:in)?|susun)\s+(?:time ?blocks?|blok waktu|jadwal(?:nya)?)\b/i.test(text);
    if (planDay || isRecap || carry || removeM || arrange) {
      if (!flags.planning) { await say(T('Daily planning is switched off (PM_DAILY_PLANNING_ENABLED).', 'Daily planning lagi dimatiin (PM_DAILY_PLANNING_ENABLED).')); return true; }
      const day = planDay && /besok|tomorrow/i.test(planDay[1] || '') ? addDays(n.date, 1) : n.date;
      if (planDay) await planner.open(day);
      else if (isRecap) await planner.recap(n.date);
      else if (carry) await planner.carry(n.date, addDays(n.date, 1));
      else if (removeM) await planner.remove(Number(removeM[1]), n.date);
      else await planner.blocks(n.date);
      return true;
    }
    if (flags.planning && await planner.progress(text, n.date).catch(() => false)) return true;
    // Departure (AG-03/05).
    const leave = text.match(/^(?:kapan\s+(?:gw\s+|gue\s+)?(?:harus\s+)?berangkat|when\s+(?:should|do)\s+i\s+(?:need\s+to\s+)?leave|departure(?:\s+alert)?)(?:\s+(?:ke|to|for|buat))?\s*(.*?)\??$/i);
    if (leave) { await travel.start(leave[1].trim()); return true; }
    // Handoff prompt and next steps (AG-14).
    const ho = text.match(/^(?:bikinin|buatin|bikin|buat|draft|make|create|write)\s+(?:a\s+|the\s+)?(?:handoff\s+)?prompt(?:\s+(?:buat|for|to|ke)\s+(claude|chatgpt|gpt))?(?:\s+(?:buat|for|untuk|tentang|about|soal))?\s*(.*)$/i);
    const nx = !/^next steps?\s+(?:setelah|after)\b/i.test(text) && text.match(/^next steps?\s*(?:buat|for|untuk|:)?\s*(.+)$/i);
    if (ho || nx) {
      const q = (ho ? ho[2] : nx[1]).trim();
      const t = await pickTask(q, ho ? 'ho_draft' : 'ho_next');
      if (t) await (ho ? handoffs.handoff(t, { tool: /gpt/i.test(ho[1] || '') ? 'ChatGPT' : 'Claude' }) : handoffs.nextSteps(t));
      return true;
    }
    // Relationships (AG-11).
    const clear = text.match(/^(?:clear|hapus|kosongin)\s+(?:waiting(?: on)?|nunggu)\s+(?:buat|for|di)?\s*(.+)$/i);
    if (clear) { await clearWaiting(clear[1]); return true; }
    const rel = readRelation(text);
    if (rel && !text.includes('\n')) { await relationFromText(rel); return true; }
    // A pasted report or a multi-line list (AG-13).
    if (text.includes('\n') && looksLikeReport(text) && !quickAppUpdates(text)) { await intake.start(parseReport(text), { source: `msg${m.message_id}` }); return true; }
    return false;
  }
  // One open task from a few words; several or none ask first. Returns the task, or null after asking.
  async function pickTask(q, actionType) {
    let tasks; try { tasks = (await store.allTasks()).filter((t) => t.status !== 'Done'); } catch (e) { await fail(e); return null; }
    if (!q) { await say(T('Which task?', 'Task yang mana?'), { buttons: tasks.slice(0, 8).map((t) => btn(t.title.slice(0, 50), { type: actionType, id: t.id })) }); return null; }
    const c = candidates(q, tasks);
    const hits = c.exact.length ? c.exact : c.partial;
    if (hits.length === 1) return hits[0];
    if (!hits.length) { await say(T(`No open task matches "${esc(q)}".`, `Nggak ada task terbuka yang cocok sama "${esc(q)}".`)); return null; }
    await say(T('Which one?', 'Yang mana?'), { buttons: hits.map((t) => btn(t.title.slice(0, 50), { type: actionType, id: t.id })) });
    return null;
  }

  // ---------- uncertain creates
  async function checkOp(opId, fields) {
    const found = await store.findTaskByOp(opId).catch(() => null);
    if (found) { lastFailed = null; return say(T(`Found it: "${esc(found.title)}" was saved after all. Nothing created twice.`, `Ketemu: "${esc(found.title)}" ternyata udah kesimpen. Nggak ada yang dobel.`)); }
    return say(T('Still nothing in Notion with that marker. Notion can lag a few seconds: check again shortly. Create it anyway only if you are sure; if the first one shows up later you will have two.', 'Masih belum ada di Notion. Notion kadang telat beberapa detik: cek lagi sebentar. Bikin ulang cuma kalau lo yakin; kalau yang pertama nongol belakangan, jadinya dobel.'), { buttons: [btn(T('Check again', 'Cek lagi'), { type: 'check_op', opId, fields }), btn(T('Create it anyway', 'Bikin aja'), { type: 'create_anyway', fields })] });
  }

  // ---------- relationships (AG-11)
  function relationMenu(a) {
    if (a.linkOnly) return say(T(`Tell me how "${esc(a.title)}" connects, e.g. "${esc(a.title)} itu prerequisite buat &lt;other task&gt;", or "&lt;other task&gt; blocked by ${esc(a.title)}".`, `Bilang hubungannya, contoh "${esc(a.title)} itu prerequisite buat &lt;task lain&gt;", atau "&lt;task lain&gt; blocked by ${esc(a.title)}".`));
    const it = a.it || { title: a.text };
    const newTitle = it.title || a.text;
    const b = (mode, label) => btn(label, { type: 'rel_pick', mode, id: a.id, title: a.title, it, text: a.text });
    return say(T(`How does "${esc(newTitle)}" relate to "${esc(a.title)}"?`, `"${esc(newTitle)}" hubungannya sama "${esc(a.title)}" gimana?`), { buttons: [
      ...(a.text ? [b('update', T('Update: add this as a note', 'Update: tambahin sebagai catatan'))] : []),
      b('related', T('Related task (no order)', 'Task terkait (tanpa urutan)')),
      b('prereq', T(`New task must be done first`, `Task baru harus kelar duluan`)),
      b('next', T('Next step after it', 'Langkah setelahnya')),
      b('separate', T('Separate task, no link', 'Task terpisah, tanpa hubungan')),
    ] });
  }
  async function relationPick(a) {
    const it = a.it || { title: a.text };
    const newTitle = it.title || a.text;
    if (a.mode === 'separate') return createTask(it, a.text);
    let sel; try { sel = await store.getTask(a.id); } catch (e) { return fail(e); }
    if (!sel) return say(T('That task is gone from Notion.', 'Task itu udah nggak ada di Notion.'));
    if (a.mode === 'update') {
      const details = [sel.details, `${pretty(now().date)}: ${a.text}`].filter((x) => x && x.trim()).join('\n').slice(0, 1900);
      return ops.propose({ kind: 'task', title: T(`note on ${sel.title}`, `catatan di ${sel.title}`), text: T(`Add this note to the Details of "${esc(sel.title)}"?\n• ${esc(a.text)}\nExisting text stays. Status and due date do not change.`, `Tambahin catatan ini ke Details "${esc(sel.title)}"?\n• ${esc(a.text)}\nTeks lama tetep. Status sama deadline nggak berubah.`), yes: T('Yes — add note', 'Ya — tambahin catatan'), ops: [{ type: 'task_update', id: sel.id, title: sel.title, patch: { details }, before: { details: sel.details || '' }, doneText: T(`Note added to "${esc(sel.title)}"`, `Catatan masuk ke "${esc(sel.title)}"`) }] });
    }
    if (await needSchema()) return;
    const create = { type: 'task_create', opId: newOpId(), fields: { title: newTitle, area: it.area || sel.area || null, priority: it.priority || null, ...(it.date ? { due: it.date, time: it.time } : {}) }, ref: 'new', title: T(`New task "${newTitle}"`, `Task baru "${newTitle}"`) };
    if (a.mode === 'related') return ops.propose({ kind: 'task', title: T('related task', 'task terkait'), text: T(`Create "${esc(newTitle)}" as a task related to "${esc(sel.title)}"? Related means connected, with no order between them.`, `Bikin "${esc(newTitle)}" sebagai task terkait "${esc(sel.title)}"? Terkait artinya nyambung, tanpa urutan.`), yes: T('Yes — create and link', 'Ya — bikin dan hubungin'), ops: [create, { type: 'link', id: { ref: 'new' }, field: 'related', add: [sel.id], title: T(`Linked as related to "${sel.title}"`, `Dihubungin ke "${sel.title}"`) }] });
    if (a.mode === 'prereq') return ops.propose({ kind: 'task', title: T('prerequisite', 'prasyarat'), text: T(`Create "${esc(newTitle)}" and record: "${esc(sel.title)}" cannot start until "${esc(newTitle)}" is Done?`, `Bikin "${esc(newTitle)}" dan catat: "${esc(sel.title)}" nggak bisa mulai sebelum "${esc(newTitle)}" Done?`), yes: T('Yes — create and link', 'Ya — bikin dan hubungin'), ops: [create, { type: 'link', id: sel.id, field: 'blockedBy', add: [{ ref: 'new' }], before: sel.blockedBy || [], title: T(`"${sel.title}" now waits for "${newTitle}"`, `"${sel.title}" sekarang nunggu "${newTitle}"`) }] });
    if (a.mode === 'next') return say(T(`Must "${esc(sel.title)}" be Done before "${esc(newTitle)}" can start?`, `"${esc(sel.title)}" harus Done dulu sebelum "${esc(newTitle)}" bisa mulai?`), { buttons: [btn(T('Yes, it must finish first', 'Iya, harus kelar dulu'), { type: 'rel_next', id: sel.id, title: sel.title, it, block: true }), btn(T('No, just related', 'Nggak, cuma terkait'), { type: 'rel_next', id: sel.id, title: sel.title, it, block: false })] });
  }
  async function relationNext(a) {
    if (await needSchema()) return;
    const it = a.it; const newTitle = it.title;
    const create = { type: 'task_create', opId: newOpId(), fields: { title: newTitle, area: it.area || null, ...(it.date ? { due: it.date, time: it.time } : {}) }, ref: 'new', title: T(`New task "${newTitle}"`, `Task baru "${newTitle}"`) };
    const link = a.block ? { type: 'link', id: { ref: 'new' }, field: 'blockedBy', add: [a.id], title: T(`"${newTitle}" waits for "${a.title}"`, `"${newTitle}" nunggu "${a.title}"`) } : { type: 'link', id: { ref: 'new' }, field: 'related', add: [a.id], title: T(`Linked as related to "${a.title}"`, `Dihubungin ke "${a.title}"`) };
    return ops.propose({ kind: 'task', title: T('next step', 'langkah berikutnya'), text: a.block ? T(`Create "${esc(newTitle)}": it cannot start until "${esc(a.title)}" is Done.`, `Bikin "${esc(newTitle)}": nggak bisa mulai sebelum "${esc(a.title)}" Done.`) : T(`Create "${esc(newTitle)}" as related to "${esc(a.title)}", with no order.`, `Bikin "${esc(newTitle)}" terkait "${esc(a.title)}", tanpa urutan.`), yes: T('Yes — create and link', 'Ya — bikin dan hubungin'), ops: [create, link] });
  }
  // Resolves the tasks a relationship sentence names. fixed: ids already chosen by the owner.
  async function relationFromText(rel, fixed = {}) {
    let all; try { all = await store.allTasks(); } catch (e) { return fail(e); }
    const openT = all.filter((t) => t.status !== 'Done');
    const byId = new Map(all.map((t) => [t.id, t]));
    const find = async (role, q) => {
      if (fixed[role]) return byId.get(fixed[role]) || null;
      const c = candidates(q, openT); const hits = c.exact.length ? c.exact : c.partial;
      if (hits.length === 1) return hits[0];
      if (!hits.length) { await say(T(`No open task matches "${esc(q)}". Capture it first, then link it.`, `Nggak ada task terbuka yang cocok sama "${esc(q)}". Tulis dulu task-nya, baru dihubungin.`)); return false; }
      await say(T(`Which task is "${esc(q)}"?`, `"${esc(q)}" itu task yang mana?`), { buttons: hits.map((t) => btn(t.title.slice(0, 50), { type: 'rel_choose', rel, fixed: { ...fixed, [role]: t.id } })) });
      return false;
    };
    if (rel.type === 'prereq') {
      const pre = await find('pre', rel.pre); if (!pre) return;
      const dep = await find('dep', rel.dep); if (!dep) return;
      if (await needSchema()) return;
      if ((dep.blockedBy || []).includes(pre.id)) return say(T(`Already recorded: "${esc(dep.title)}" is blocked by "${esc(pre.title)}".`, `Udah kecatat: "${esc(dep.title)}" keblok sama "${esc(pre.title)}".`));
      if (wouldCycle(dep.id, pre.id, byId)) return say(T(`That would make a loop: "${esc(pre.title)}" already waits (directly or through others) for "${esc(dep.title)}". Two tasks cannot each wait for the other, so I did not save it.`, `Itu bikin muter: "${esc(pre.title)}" udah nunggu (langsung atau lewat task lain) "${esc(dep.title)}". Dua task nggak bisa saling nunggu, jadi nggak gue simpen.`));
      return ops.propose({ kind: 'task', title: T('dependency', 'ketergantungan'), text: T(`"${esc(dep.title)}" is blocked by "${esc(pre.title)}": it cannot start until "${esc(pre.title)}" is Done. Status and due dates do not change.`, `"${esc(dep.title)}" keblok sama "${esc(pre.title)}": nggak bisa mulai sebelum "${esc(pre.title)}" Done. Status sama deadline nggak berubah.`), yes: T('Yes — save the dependency', 'Ya — simpen'), ops: [{ type: 'link', id: dep.id, field: 'blockedBy', add: [pre.id], before: dep.blockedBy || [], title: T(`"${dep.title}" now waits for "${pre.title}"`, `"${dep.title}" sekarang nunggu "${pre.title}"`) }] });
    }
    if (rel.type === 'next') {
      const after = await find('after', rel.after); if (!after) return;
      const it = normaliseIntent({ intent: 'task', title: rel.next }, rel.next, now().date);
      return say(T(`Must "${esc(after.title)}" be Done before "${esc(it.title)}" can start?`, `"${esc(after.title)}" harus Done dulu sebelum "${esc(it.title)}" bisa mulai?`), { buttons: [btn(T('Yes, it must finish first', 'Iya, harus kelar dulu'), { type: 'rel_next', id: after.id, title: after.title, it, block: true }), btn(T('No, just related', 'Nggak, cuma terkait'), { type: 'rel_next', id: after.id, title: after.title, it, block: false })] });
    }
    if (rel.type === 'waiting') {
      const c = candidates(rel.task, openT); const hits = c.exact.length ? c.exact : c.partial;
      const task = fixed.task ? byId.get(fixed.task) : hits.length === 1 ? hits[0] : null;
      if (!task && hits.length > 1) return say(T(`Which task is "${esc(rel.task)}"?`, `"${esc(rel.task)}" itu task yang mana?`), { buttons: hits.map((t) => btn(t.title.slice(0, 50), { type: 'rel_choose', rel, fixed: { task: t.id } })) });
      return say(T(`What exactly are you waiting for from ${esc(rel.on)}, and which task does it hold up? Reply like "cleaned dataset; blocks analysis task". I will not set a date or make ${esc(rel.on)} the owner of anything.`, `Lo nunggu apa persisnya dari ${esc(rel.on)}, dan task mana yang ketahan? Reply kayak "cleaned dataset; blok analysis task". Gue nggak bakal pasang tanggal atau jadiin ${esc(rel.on)} owner apa pun.`), { forceReply: true, then: { type: 'rel_wait', taskId: task?.id || null, taskTitle: task?.title || rel.task, on: rel.on } });
    }
  }
  async function waitingAnswer(p, text) {
    const r = readWaitingAnswer(text);
    if (!r.on) return say(T('I need what you are waiting for.', 'Gue butuh lo nunggu apa.'), { forceReply: true, then: p });
    let openT; try { openT = (await store.allTasks()).filter((t) => t.status !== 'Done'); } catch (e) { return fail(e); }
    let target = null;
    if (r.blocks) { const c = candidates(r.blocks, openT); const hits = c.exact.length ? c.exact : c.partial; if (hits.length === 1) target = hits[0]; else if (hits.length > 1) return say(T(`Several tasks match "${esc(r.blocks)}". Reply again with the exact task name.`, `Beberapa task cocok sama "${esc(r.blocks)}". Reply lagi pake nama task persisnya.`), { forceReply: true, then: p }); else return say(T(`No open task matches "${esc(r.blocks)}". Capture it first, then tell me again.`, `Nggak ada task terbuka yang cocok sama "${esc(r.blocks)}". Tulis dulu task-nya, terus bilang lagi.`)); }
    else if (p.taskId) target = openT.find((t) => t.id === p.taskId) || null;
    if (!target) return say(T('Which task does it hold up? Reply with the task name.', 'Task mana yang ketahan? Reply pake nama task-nya.'), { forceReply: true, then: { ...p } });
    if (await needSchema()) return;
    const value = new RegExp(p.on.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(r.on) ? r.on : `${r.on} (${p.on})`;
    return ops.propose({ kind: 'task', title: T('waiting on', 'nunggu'), text: T(`Mark "${esc(target.title)}" as waiting on: ${esc(value)}?\nIt stays out of time blocks until you clear it. No date, no owner change.`, `Tandai "${esc(target.title)}" lagi nunggu: ${esc(value)}?\nNggak dikasih slot waktu sampai lo kosongin. Nggak ada tanggal, owner nggak berubah.`), yes: T('Yes — save', 'Ya — simpen'), ops: [{ type: 'task_update', id: target.id, title: target.title, patch: { waitingOn: value }, before: { waitingOn: target.waitingOn || '' } }] });
  }
  async function clearWaiting(q) {
    const t = await pickTask(q, 'ho_next'); if (!t) return;
    if (!(t.waitingOn || '').trim()) return say(T(`"${esc(t.title)}" is not waiting on anything.`, `"${esc(t.title)}" nggak lagi nunggu apa-apa.`));
    return ops.propose({ kind: 'task', title: T('clear waiting', 'kosongin nunggu'), text: T(`Clear "${esc(t.waitingOn)}" from "${esc(t.title)}"? Its status and due date do not change.`, `Kosongin "${esc(t.waitingOn)}" dari "${esc(t.title)}"? Status sama deadline nggak berubah.`), yes: T('Yes — clear it', 'Ya — kosongin'), ops: [{ type: 'task_update', id: t.id, title: t.title, patch: { waitingOn: '' }, before: { waitingOn: t.waitingOn } }] });
  }

  // ---------- questions (AG-01, AG-04)
  const STAGE_TERMS = /\b(rejected|withdrawn|reject|withdraw|ditolak|tolak|mundur)\b/i;
  const SCHEDULE_Q = /\b(this week|minggu ini|next week|minggu depan|schedule|jadwal|agenda|what'?s due|deadline apa|apa aja deadline)\b/i;
  async function answerQuestion(text) {
    const p = await ops.active().catch(() => null);
    if (STAGE_TERMS.test(text)) {
      await say(T('Rejected = the company turned the application down. Withdrawn = you pulled out yourself.', 'Rejected kalau perusahaan yang nolak lamaran lo; Withdrawn kalau lo sendiri yang mundur.'));
      if (p) await ops.reshow(T('Still waiting for your tap:\n\n', 'Masih nunggu tap lo:\n\n'));
      return;
    }
    if (SCHEDULE_Q.test(text)) return sendWeek();
    if (llm.enabled) {
      try {
        const a = await llm.generate([{ text: `The owner asked: ${text}\nAnswer briefly in ${lastLang === 'id' ? 'casual Indonesian' : 'English'}. You cannot see their Notion or calendar in this reply; if the answer needs their data, say which command shows it (/today, /week, /tasks, /apps, /career, /followups). Do not invent facts about them.` }]);
        await say(esc(a));
        if (p) await ops.reshow(T('Still waiting for your tap:\n\n', 'Masih nunggu tap lo:\n\n'));
        return;
      } catch (e) { log.warn?.('question model failed', e?.message); }
    }
    // Model down or failed (AG-07): choices, never a silent Task. Nothing is saved.
    await say(T('I cannot read free questions while the model is down. What is this about?', 'Gue nggak bisa baca pertanyaan bebas pas model-nya down. Ini soal apa?'), { buttons: [btn(T('New task', 'Task baru'), { type: 'create_task', it: localIntent(text, now().date) }), btn(T('An existing item', 'Item yang udah ada'), { type: 'list_open' }), btn(T('Just a question', 'Cuma nanya'), { type: 'q_help' })] });
    if (p) await ops.reshow(T('Still waiting for your tap:\n\n', 'Masih nunggu tap lo:\n\n'));
  }

  async function handleCommand(cmd, arg) {
    switch (cmd) {
      case 'start': case 'help': return say(HELP[lastLang] || HELP.en);
      case 'add': return arg ? capture(arg, { force: 'task' }) : say(T('Usage: /add buy printer paper friday', 'Cara pakai: /add beli kertas printer jumat'));
      case 'today': return sendDigest({ manual: true });
      case 'week': return sendWeek();
      case 'tasks': return listTasks();
      case 'apps': return /^(stale|basi|lama)/i.test(arg) ? listStale() : listApps();
      case 'done': return pickDone();
      case 'plan': return startPlan(arg);
      case 'brief': return startBrief(arg);
      case 'shift': return logShift(arg);
      case 'net': case 'met': return net.log(arg);
      case 'prep': return net.prep(arg);
      case 'career': return career.career();
      case 'app': return career.appDetail(arg);
      case 'people': case 'person': return career.people(arg);
      case 'followups': case 'followup': return net.followups();
      case 'usage': return say(llm.enabled ? usageNote(llm.usage(), lastLang) + (llm.model() ? `\nModel: ${llm.model()}` : '') : T('No language model key is set, so only commands and simple capture work.', 'Belum ada key model, jadi cuma command sama capture sederhana yang jalan.'));
      case 'lang': return setLang(['en', 'id', 'auto'].includes(arg) ? arg : null);
      case 'retry':
        if (lastFailed?.uncertainOp) return checkOp(lastFailed.uncertainOp, lastFailed.fields);
        return lastFailed ? capture(lastFailed) : say(T('Nothing to retry.', 'Nggak ada yang perlu diulang.'));
      default: return say(T('Unknown command. /help lists them.', 'Command nggak dikenal. Cek /help.'));
    }
  }

  async function setLang(m) {
    if (!m) return say('Usage: /lang en | id | auto');
    langMode = m; lastLang = m === 'auto' ? lastLang : m;
    try { await store.setState('lang', m); } catch (e) { return fail(e); }
    return say(m === 'id' ? 'Oke, gue pake bahasa Indonesia mulai sekarang.' : m === 'en' ? 'Done, English from now on.' : 'Auto: I reply in the language you write in.');
  }

  // ---------- capture (Table A)
  async function understand(text) {
    const n = now();
    if (!llm.enabled) return { error: { service: 'llm', status: 401, message: 'no key' } };
    try {
      const raw = await llm.generate([{ text: `${PARSE_PROMPT(n.date, n.weekday)}\n\nMessage: ${text}` }], { json: true, system: 'You extract structured data. Output JSON only.' });
      return { intent: normaliseIntent(raw, text, n.date) };
    } catch (e) { return { error: e }; }
  }

  async function capture(text, { force } = {}) {
    // A new write request replaces a pending proposal; its buttons stop working (F20).
    if (await ops.active().catch(() => null)) await ops.supersede(T('this new request', 'request baru ini'));
    // Stage updates written as "X -> rejected" need no language model, and several can come in one message.
    let quick = force ? null : quickAppUpdates(text);
    if (quick && quick.length === 1) {
      // One line that names no known application is probably not an update: let the normal path read it.
      try { if (resolveApp(quick[0].target, await store.openApps()).none) quick = null; } catch (e) { return fail(e); }
    }
    if (quick) return proposeStages(quick);
    const u = await understand(text);
    if (u.error) {
      // Table A row 8: the model is unreachable, so the rules do what they can (date, time, title) and say so.
      log.error?.(`understand failed: ${u.error.status} ${u.error.message}`);
      const it = localIntent(text, now().date);
      const t = await createTask(it, text, { note: T('The language model is not reachable, so I read this by rule: check the title and date.', 'Language model-nya lagi nggak bisa diakses, jadi gue baca pake aturan: cek judul sama tanggalnya.') });
      if (t) {
        const how = explain(u.error, lastLang);
        const use = llm.enabled ? usageNote(llm.usage(), lastLang) : '';
        await say(`${how}${use ? `\n${use}` : ''}`);
      }
      return;
    }
    const it = u.intent;
    if (force === 'task' && ['unclear', 'question'].includes(it.intent)) it.intent = 'task';

    // Table A row 7: a message that matches an open Roadmap task.
    if (['task', 'done'].includes(it.intent)) {
      let road = [];
      try { road = (await store.roadmap()).filter((r) => r.status !== 'Done'); } catch { road = []; }
      const hit = bestMatches(it.title, road, (r) => r.title, 0.6)[0];
      if (hit) {
        return say(T(`That looks like the roadmap task "${esc(hit.title)}".`, `Kayaknya ini roadmap task "${esc(hit.title)}".`), {
          buttons: [btn(T('Mark that roadmap task Done', 'Tandai roadmap task itu Done'), { type: 'road_done', id: hit.id, statusType: hit.statusType, title: hit.title }),
            btn(T('No, create a separate Task', 'Bukan, bikin Task baru'), { type: 'create_task', it })],
        });
      }
    }
    // An existing task with the same name, or one these words clearly point at: ask before duplicating (AG-01).
    if (it.intent === 'task' && !force) {
      let all = null;
      try { all = await store.allTasks(); } catch { all = null; }
      if (all) {
        const openT = all.filter((t) => t.status !== 'Done');
        const c = candidates(it.title || text, openT);
        if (c.exact.length === 1) return say(T(`"${esc(c.exact[0].title)}" already exists. Is this an update to it, or a separate task?`, `"${esc(c.exact[0].title)}" udah ada. Ini update buat task itu, atau task terpisah?`), { buttons: [btn(T('About the existing task', 'Soal task yang ada'), { type: 'rel_menu', id: c.exact[0].id, title: c.exact[0].title, it, text }), btn(T('Separate task', 'Task terpisah'), { type: 'create_task', it })] });
        const hits = c.exact.length ? c.exact : c.partial;
        if (hits.length) return say(T(`Is this about ${hits.length === 1 ? 'this task' : 'one of these'}?${c.more ? ' (more match; add words to narrow it)' : ''}`, `Ini soal ${hits.length === 1 ? 'task ini' : 'salah satu ini'}?${c.more ? ' (masih ada yang cocok; tambahin kata biar spesifik)' : ''}`), { buttons: [...hits.map((t) => btn(`↻ ${t.title.slice(0, 48)}`, { type: 'rel_menu', id: t.id, title: t.title, it, text })), btn(T('No, a new task', 'Bukan, task baru'), { type: 'create_task', it })] });
        const done = all.filter((t) => t.status === 'Done' && candidates(it.title || text, [t]).exact.length);
        if (done.length === 1) return say(T(`"${esc(done[0].title)}" exists and is Done. Reopen it, or a separate task?`, `"${esc(done[0].title)}" ada dan udah Done. Buka lagi, atau task terpisah?`), { buttons: [btn(T('Reopen it', 'Buka lagi'), { type: 'reopen', id: done[0].id, title: done[0].title }), btn(T('Separate task', 'Task terpisah'), { type: 'create_task', it })] });
      }
    }
    switch (it.intent) {
      case 'unclear':
        return say(T(`"${esc(text)}": a new Task or an Application?`, `"${esc(text)}": Task baru atau lamaran kerja?`), {
          buttons: [btn('Task', { type: 'create_task', it: { ...it, title: it.title || text } }), btn(T('Application', 'Lamaran'), { type: 'create_app', it: { ...it, company: it.company || text } })],
        });
      case 'application': return createApp(it);
      case 'app_update': return proposeStage(it);
      case 'done': return proposeDone(it);
      case 'delete': return proposeDelete(it);
      case 'event': return proposeEvent(it);
      case 'event_edit': case 'event_delete': return proposeEventChange(it);
      case 'question': return answerQuestion(text);
      default: return createTask(it, text);
    }
  }

  async function createTask(it, text = '', { note: extra = '' } = {}) {
    const fields = { title: it.title || text, area: it.area || (it.isProject ? 'Coursework' : null), priority: it.priority };
    if (it.date) { fields.due = it.date; fields.time = it.time; }
    let t;
    try {
      const r = await createWithMarker(fields);
      if (r.uncertain) { lastFailed = { uncertainOp: r.opId, fields, text: text || it.title }; await say(r.text, { buttons: [btn(T('Check again', 'Cek lagi'), { type: 'check_op', opId: r.opId, fields })] }); return null; }
      t = r.task;
    } catch (e) { lastFailed = text || it.title; return fail(e); }
    const note = it.invalidDate ? T('That date does not exist, so I filed it without one. Tell me the right date below.', 'Tanggal itu nggak ada di kalender, jadi gue simpen tanpa tanggal dulu. Kasih tanggal yang bener di bawah ya.') : '';
    await sayCreated(t, { note: [note, extra].filter(Boolean).join('\n') });
    await askFollowUp(t, { needDate: !t.due });
    if (it.isProject || t.area === 'Coursework') await askBrief(t);
    return t;
  }

  async function createApp(it) {
    const n = now();
    const company = it.company || it.title;
    const title = it.role ? `${company} — ${it.role}` : company;
    const fields = { title, company, role: it.role, stage: it.stage || 'Applied', appliedOn: n.date, lastUpdate: n.date };
    if (it.date) { fields.due = it.date; fields.time = it.time; }
    const days = FOLLOW_UP_DAYS[fields.stage];
    if (days) fields.followUp = addDays(n.date, days);
    let a;
    try { a = await store.createApp(fields); } catch (e) { lastFailed = title; return fail(e); }
    await sayCreated(a);
    if (!a.due) await say(T(`Any deadline or next-step date for ${esc(company)}? Reply with a date, or "none".`, `Ada deadline atau tanggal next step buat ${esc(company)}? Reply pake tanggal, atau "none".`), { forceReply: true, then: { type: 'set_date', kind: 'app', id: a.id, title: a.title } });
    return a;
  }

  // Table D row 1: say exactly what was written.
  async function sayCreated(item, { note = '' } = {}) {
    const lines = [item.kind === 'task' ? T('Filed a Task in Notion:', 'Udah gue tulis Task di Notion:') : T('Filed an Application in Notion:', 'Udah gue tulis lamaran di Notion:')];
    lines.push(`• ${T('Title', 'Judul')}: ${esc(item.title)}`);
    if (item.kind === 'task') {
      lines.push(`• Area: ${item.area || '—'}`, `• ${T('Priority', 'Prioritas')}: ${item.priority || '—'}`, `• Status: ${item.status}`);
      lines.push(`• Due: ${item.due ? pretty(item.due, item.time) : T('none', 'belum ada')}`);
    } else {
      lines.push(`• ${T('Company', 'Perusahaan')}: ${esc(item.company)}`, `• Role: ${esc(item.role) || '—'}`, `• Stage: ${item.stage}`);
      lines.push(`• Deadline: ${item.due ? pretty(item.due, item.time) : T('none', 'belum ada')}`);
      if (item.followUp) lines.push(`• ${T('Next follow-up', 'Follow-up berikutnya')}: ${pretty(item.followUp)}`);
    }
    if (item.url) lines.push(`<a href="${item.url}">${T('Open in Notion', 'Buka di Notion')}</a>`);
    if (note) lines.push('', note);
    const expires = clock().getTime() + UNDO_MS;
    await say(lines.join('\n'), {
      buttons: [btn(T('Change date', 'Ganti tanggal'), { type: 'ask_date', kind: item.kind, id: item.id, title: item.title, due: item.due }),
        btn(T('Change kind', 'Ganti jenis'), { type: 'switch_kind', item, expires }),
        btn('Undo', { type: 'undo', kind: item.kind, id: item.id, title: item.title, expires })],
    });
  }

  // Table A rows 2 and 5: ask the due date if missing, and what the task is for, so prep help is possible.
  async function askFollowUp(t, { needDate }) {
    const q = needDate
      ? T(`When is "${esc(t.title)}" due, and what is it for? Reply here, for example "fri, prep for the AIB interview, cover credit risk basics".`, `"${esc(t.title)}" deadline-nya kapan, dan buat apa? Reply di sini, contoh "jumat, buat interview AIB, bahas basic credit risk".`)
      : T(`What is "${esc(t.title)}" for, or what should it cover? Reply and I will help you prep.`, `"${esc(t.title)}" buat apa, atau mau bahas apa aja? Reply, nanti gue bantu siapin.`);
    await say(q, { forceReply: true, then: { type: 'details', id: t.id, title: t.title, needDate } });
  }
  async function askBrief(t) {
    await say(T(`"${esc(t.title)}" sounds like a project. Reply to this with the brief (PDF, Word, or paste the text) and I will draft a task breakdown and a timeline.`, `"${esc(t.title)}" kayaknya project. Reply pesan ini pake brief-nya (PDF, Word, atau paste teksnya), nanti gue bikinin breakdown task sama timeline.`), { forceReply: true, then: { type: 'brief', id: t.id, title: t.title, due: t.due } });
  }

  // ---------- replies to a question the bot asked
  async function handleReply(p, m, text) {
    const n = now();
    try {
      if (p.type === 'details') {
        const d = readDate(text, n.date);
        const patch = { details: text };
        if (p.needDate && d.date) { patch.due = d.date; patch.time = d.time; }
        const t = await store.updateTask(p.id, patch);
        const lines = [T(`Saved on "${esc(t.title)}":`, `Kesimpen di "${esc(t.title)}":`), `• Details: ${esc(text)}`];
        if (patch.due) lines.push(`• Due: ${pretty(t.due, t.time)}`);
        else if (p.needDate) lines.push(d.invalid ? T('• That date does not exist. Still no due date: tap Change date.', '• Tanggal itu nggak ada. Masih tanpa deadline: tap Ganti tanggal.') : T('• No date found, still no due date. Tap Change date when you know it.', '• Nggak ketemu tanggal, jadi masih tanpa deadline. Tap Ganti tanggal kalau udah tau.'));
        await say(lines.join('\n'), { buttons: [btn(T('Change date', 'Ganti tanggal'), { type: 'ask_date', kind: 'task', id: t.id, title: t.title, due: t.due })] });
        if (llm.enabled) {
          try {
            const help = await llm.generate([{ text: `Task: ${t.title}\nDue: ${t.due ? pretty(t.due, t.time) : 'unknown'}\nWhat it is for: ${text}\nToday: ${pretty(n.date)}\nReply in ${lastLang === 'id' ? 'casual Indonesian' : 'English'}. Give a short prep plan: 3 to 5 bullets with concrete next actions and what to bring or read. Do not invent facts about people or companies.` }]);
            await say(esc(help), { buttons: [btn(T('Draft a handoff prompt', 'Bikin prompt handoff'), { type: 'ho_draft', id: t.id }), btn(T('Link to another task', 'Hubungin ke task lain'), { type: 'rel_menu', id: t.id, title: t.title, text: '', linkOnly: true })] });
          } catch (e) { await say(T('Could not draft prep help: ', 'Gagal bikin bantuan prep: ') + explain(e, lastLang)); }
        }
        return;
      }
      if (p.type === 'set_date') {
        if (/^(none|no|nggak ada|gak ada|ga ada|-)$/i.test(text)) return say(T('Okay, no date.', 'Oke, tanpa tanggal.'));
        const d = readDate(text, n.date);
        if (!d.date) return say(d.invalid ? T('That date does not exist. Tap Change date and try again.', 'Tanggal itu nggak ada. Tap Ganti tanggal terus coba lagi.') : T('I could not read a date there. Tap Change date and try again.', 'Gue nggak nemu tanggal di situ. Tap Ganti tanggal terus coba lagi.'));
        // Table D row 4: changing an existing date needs a confirmation showing old and new.
        if (p.due) {
          return say(T(`Move "${esc(p.title)}" from ${pretty(p.due)} to ${pretty(d.date, d.time)}?`, `Pindahin "${esc(p.title)}" dari ${pretty(p.due)} ke ${pretty(d.date, d.time)}?`), {
            buttons: [btn(T('Yes, move it', 'Ya, pindahin'), { type: 'apply_date', kind: p.kind, id: p.id, date: d.date, time: d.time }), btn(T('No', 'Nggak'), { type: 'cancel' })],
          });
        }
        return applyDate({ kind: p.kind, id: p.id, date: d.date, time: d.time });
      }
      if (p.type === 'plan_pick') return planner.picked(p, text);
      if (p.type === 'plan_add') return intake.start(parseReport(text), { planDate: p.date });
      if (p.type === 'plan_windows') return planner.onWindows(p, text);
      if (p.type === 'plan_minutes') return planner.onMinutes(p, text);
      if (p.type === 'tr_dest') return travel.onDest(p, text);
      if (p.type === 'tr_dur') return travel.onDuration(p, text);
      if (p.type === 'tr_origin') return travel.onOrigin(p, text);
      if (p.type === 'rel_wait') return waitingAnswer(p, text);
      if (p.type === 'brief') return handleBrief(p, m, text);
      if (p.type === 'plan') return handlePlan(p, m, text);
      if (p.type === 'net') return net.log(text);
      if (p.type === 'event_date') {
        const d = readDate(text, n.date);
        if (!d.date) return say(T('No valid date found. Send the event again with a date.', 'Nggak ada tanggal yang valid. Kirim ulang event-nya pake tanggal.'));
        return proposeEvent({ ...p.it, date: d.date, eventStart: d.time || p.it.eventStart });
      }
    } catch (e) { return fail(e); }
  }

  async function applyDate({ kind, id, date, time }) {
    const item = kind === 'task' ? await store.updateTask(id, { due: date, time }) : await store.updateApp(id, { due: date, time });
    return say(T(`Done. "${esc(item.title)}" is now due ${pretty(item.due, item.time)}.`, `Beres. "${esc(item.title)}" sekarang deadline ${pretty(item.due, item.time)}.`));
  }

  // ---------- files: a PDF goes to the model as it is, Word and plain text are read here
  const DOCX = /wordprocessingml|\.docx$/i;
  const fileKind = (d) => (/pdf/i.test(d.mime_type || '') || /\.pdf$/i.test(d.file_name || '') ? 'pdf' : DOCX.test(`${d.mime_type || ''} ${d.file_name || ''}`) ? 'docx' : /^text\//.test(d.mime_type || '') || /\.(txt|md)$/i.test(d.file_name || '') ? 'text' : null);
  const UNSUPPORTED = () => T('I can read PDF, Word (.docx) and plain text files. Old .doc files and photos are not supported: export to PDF first.', 'Gue bisa baca PDF, Word (.docx) sama file teks. File .doc lama sama foto belum bisa: export ke PDF dulu.');
  // Returns { part, text }: a model part for a PDF, or the plain text of a Word or text file.
  async function readFile(d) {
    const kind = fileKind(d);
    const buf = await tg.download(d.file_id);
    if (kind === 'pdf') return { part: { inline_data: { mime_type: 'application/pdf', data: buf.toString('base64') } }, text: '' };
    return { part: null, text: (kind === 'docx' ? docxText(buf) : buf.toString('utf8')).slice(0, 60000) };
  }
  // A file sent on its own: ask what it is, then which project it belongs to.
  async function offerDoc(d, caption) {
    if (!fileKind(d)) return say(UNSUPPORTED());
    const doc = { file_id: d.file_id, mime_type: d.mime_type, file_name: d.file_name };
    return say(T(`Got "${esc(d.file_name || 'the file')}". What is it?`, `"${esc(d.file_name || 'File')}" udah masuk. Ini apa?`), {
      buttons: [btn(T('Meeting notes: who does what, by when', 'Notulen: siapa ngerjain apa, kapan'), { type: 'doc_kind', kind: 'plan', doc, caption }),
        btn(T('Project brief: suggest a breakdown', 'Brief project: saranin breakdown'), { type: 'doc_kind', kind: 'brief', doc, caption })],
    });
  }
  async function pickDocProject(a) {
    const tasks = await projectTasks();
    const name = (a.caption || (a.doc.file_name || 'Project').replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ')).slice(0, 80);
    return say(T('Which project is it for?', 'Buat project yang mana?'), {
      buttons: [...tasks.slice(0, 8).map((t) => btn(t.title.slice(0, 40), { type: 'doc_for', kind: a.kind, doc: a.doc, caption: a.caption, id: t.id, title: t.title, due: t.due })),
        btn(T(`New project: ${name.slice(0, 30)}`, `Project baru: ${name.slice(0, 30)}`), { type: 'doc_new', kind: a.kind, doc: a.doc, caption: a.caption, name })],
    });
  }
  const runDoc = (a, p) => (a.kind === 'plan' ? handlePlan(p, { document: a.doc }, '') : handleBrief(p, { document: a.doc }, ''));

  // ---------- project brief, breakdown, agreed plan (Table A row 1)
  async function handleBrief(p, m, text) {
    if (!llm.enabled) return say(T('I need the language model for a breakdown. Set GEMINI_API_KEY first.', 'Buat breakdown gue butuh language model. Isi GEMINI_API_KEY dulu.'));
    const n = now();
    const partsIn = [];
    let briefNote = text;
    if (m.document) {
      if (!fileKind(m.document)) return say(UNSUPPORTED(), { forceReply: true, then: p });
      const f = await readFile(m.document);
      if (f.part) partsIn.push(f.part); else text = `${text ? `${text}\n` : ''}${f.text}`;
      briefNote = `File: ${m.document.file_name || 'brief'}`;
    }
    if (!partsIn.length && !text) return say(T('Reply with the PDF, the Word file or the brief text.', 'Reply pake PDF, file Word, atau teks brief-nya.'), { forceReply: true, then: p });
    const due = p.due ? pretty(p.due) : 'unknown';
    partsIn.push({ text: `Project: ${p.title}\nToday: ${n.date}\nFinal due date: ${p.due || 'unknown'} (${due})\n${text ? `Brief text or notes:\n${text}\n` : ''}
Make a task breakdown and a timeline suggestion that ends on or before the due date. Return JSON only:
{"summary": two sentences on what the brief asks, "tasks":[{"title":..., "start":"YYYY-MM-DD", "end":"YYYY-MM-DD", "hours": number}], "risks":[short strings], "questions":[things to clarify with the group or lecturer]}
Use only dates from today to the due date. If the due date is unknown, plan in relative weeks starting today. Do not invent requirements the brief does not state.` });
    let out;
    try { out = await llm.generate(partsIn, { json: true, timeoutMs: 90000 }); } catch (e) { return fail(e); }
    const tasks = (out.tasks || []).filter((x) => x.title && readDate(x.start || '', n.date).date && readDate(x.end || '', n.date).date && (!p.due || x.end <= p.due));
    await store.updateTask(p.id, { brief: briefNote.slice(0, 1900), plan: JSON.stringify({ status: 'suggested', milestones: tasks.map((x) => ({ title: x.title, date: x.end, start: x.start })) }) });
    const lines = [`<b>${T('Suggested breakdown', 'Saran breakdown')} · ${esc(p.title)}</b>`, esc(out.summary || '')];
    for (const x of tasks) lines.push(`• ${pretty(x.start)} → ${pretty(x.end)}: ${esc(x.title)}${x.hours ? ` (~${x.hours}h)` : ''}`);
    if ((out.risks || []).length) lines.push('', `<b>${T('Risks', 'Risiko')}</b>`, ...out.risks.slice(0, 5).map((r) => `• ${esc(r)}`));
    if ((out.questions || []).length) lines.push('', `<b>${T('Ask the group', 'Tanyain ke grup')}</b>`, ...out.questions.slice(0, 5).map((r) => `• ${esc(r)}`));
    lines.push('', T('This is a suggestion only. When the group agrees, send /plan and paste the fixed timeline and your part.', 'Ini baru saran. Kalau grup udah sepakat, kirim /plan terus paste timeline final sama bagian lo.'));
    return say(lines.join('\n'));
  }

  async function projectTasks() { return (await store.openTasks()).filter((t) => t.area === 'Coursework' || parsePlan(t.plan) || t.brief); }
  async function startBrief(arg) {
    const tasks = await projectTasks().catch((e) => { fail(e); return null; });
    if (!tasks) return;
    const pick = arg ? bestMatches(arg, tasks)[0] : tasks.length === 1 ? tasks[0] : null;
    if (pick) return askBrief(pick);
    if (!tasks.length) return say(T('No project tasks yet. Capture one first, e.g. "derivatives group report fri 28 nov".', 'Belum ada task project. Tulis dulu, contoh "derivatives group report jumat 28 nov".'));
    return say(T('Which task is the brief for?', 'Brief-nya buat task yang mana?'), { buttons: tasks.slice(0, 8).map((t) => btn(t.title.slice(0, 40), { type: 'brief_for', id: t.id, title: t.title, due: t.due })) });
  }
  async function startPlan(arg) {
    const tasks = await projectTasks().catch((e) => { fail(e); return null; });
    if (!tasks) return;
    const pick = arg ? bestMatches(arg, tasks)[0] : tasks.length === 1 ? tasks[0] : null;
    if (pick) return askPlan(pick);
    if (!tasks.length) return say(T('No project tasks yet.', 'Belum ada task project.'));
    return say(T('Which project is the agreed plan for?', 'Plan final ini buat project yang mana?'), { buttons: tasks.slice(0, 8).map((t) => btn(t.title.slice(0, 40), { type: 'plan_for', id: t.id, title: t.title, due: t.due })) });
  }
  async function askPlan(t) {
    await say(T(`Paste the agreed timeline for "${esc(t.title)}" and your part, or reply with the meeting notes as PDF or Word. E.g. "lit review by 20 nov (me), model 24 nov (Aoife), slides 27 nov (me), submit 28 nov".`, `Paste timeline final "${esc(t.title)}" sama bagian lo, contoh "lit review 20 nov (gue), model 24 nov (Aoife), slides 27 nov (gue), submit 28 nov".`), { forceReply: true, then: { type: 'plan', id: t.id, title: t.title, due: t.due } });
  }
  // The agreed plan, typed or as meeting notes in a file: who does what by when, the next meeting, where the data comes from.
  async function handlePlan(p, m, typed) {
    const n = now();
    let text = typed || ''; const partsIn = [];
    if (m.document) {
      if (!fileKind(m.document)) return say(UNSUPPORTED(), { forceReply: true, then: p });
      const f = await readFile(m.document);
      if (f.part) partsIn.push(f.part); else text = `${text ? `${text}\n` : ''}${f.text}`;
    }
    if (!partsIn.length && !text.trim()) return say(T('Send the notes as text, PDF or Word.', 'Kirim notulennya sebagai teks, PDF, atau Word.'), { forceReply: true, then: p });
    let ms = []; let undated = []; let sources = []; let meeting = null;
    if (llm.enabled) {
      let out;
      try {
        out = await llm.generate([...partsIn, { text: `Today: ${n.date}. The owner is ${cfg.ownerNames || 'the person writing'} (also "me", "I", "gue", "gw", "saya").
These are meeting notes or an agreed timeline for the project "${p.title}". Extract JSON only:
{"milestones":[{"title": the piece of work, short, "owner": the name written in the notes or "", "date_text": the exact date words or "", "time_text": the exact time words or "", "mine": true if the owner above does it}],
 "next_meeting": {"date_text": "", "time_text": "", "place": ""},
 "data_sources": [where the data comes from, as written],
 "other": [short decisions worth keeping that are not tasks]}
Include filming or recording sessions as milestones. Copy dates as written; never invent a date, an owner or a source.${text ? `\nNotes:\n${text}` : ''}` }], { json: true, system: 'You extract structured data. Output JSON only.', timeoutMs: 90000 });
      } catch (e) { return fail(e); }
      const all = (out.milestones || []).filter((x) => x && x.title).map((x) => { const d = readDate(x.date_text || '', n.date); return { title: String(x.title).slice(0, 120), owner: String(x.owner || '').slice(0, 40), date: d.date, start: readDate(x.time_text || '', n.date).time, mine: !!x.mine }; });
      ms = all.filter((x) => x.date); undated = all.filter((x) => !x.date);
      sources = (out.data_sources || []).map(String).filter(Boolean).slice(0, 8);
      const nm = out.next_meeting || {}; const md = readDate(nm.date_text || '', n.date);
      if (md.date) { meeting = { date: md.date, start: readDate(nm.time_text || '', n.date).time, place: String(nm.place || '').slice(0, 60) }; ms.push({ title: `Next meeting${meeting.place ? ` (${meeting.place})` : ''}`, owner: '', date: meeting.date, start: meeting.start, mine: true }); }
      ms.sort((a, b) => (a.date + (a.start || '')).localeCompare(b.date + (b.start || '')));
    } else {
      if (partsIn.length) return say(T('I need the language model to read a PDF. Paste the text instead, or set GEMINI_API_KEY.', 'Buat baca PDF gue butuh language model. Paste teksnya aja, atau isi GEMINI_API_KEY.'));
      // Without the model: one milestone per line or comma part that carries a date.
      ms = text.split(/[\n,;]+/).map((s) => { const d = readDate(s, n.date); return d.date ? { title: s.replace(/\(.*?\)/g, '').trim(), owner: '', date: d.date, start: d.time, mine: /\b(me|gue|gw|saya|i)\b/i.test(s) } : null; }).filter(Boolean);
    }
    if (!ms.length) return say(T('I could not find any dated steps in that. Try one step per line with a date.', 'Gue nggak nemu langkah yang ada tanggalnya. Coba satu langkah per baris pake tanggal.'), { forceReply: true, then: p });
    const patch = { plan: JSON.stringify({ status: 'agreed', milestones: ms, undated, sources, text: text.slice(0, 1200) }), calendarEvents: '' };
    if (sources.length) patch.details = `Data: ${sources.join('; ')}`.slice(0, 1900);
    await store.updateTask(p.id, patch);
    const who = (x) => (x.mine ? T(' (yours)', ' (bagian lo)') : x.owner ? ` — ${esc(x.owner)}` : '');
    const lines = [T(`Saved the agreed plan for "${esc(p.title)}":`, `Plan final "${esc(p.title)}" udah kesimpen:`), ...ms.map((x) => `• ${pretty(x.date, x.start)}: ${esc(x.title)}${who(x)}`)];
    if (undated.length) lines.push('', T('No date in the notes, so not on the timeline:', 'Nggak ada tanggalnya di notulen, jadi nggak masuk timeline:'), ...undated.slice(0, 8).map((x) => `• ${esc(x.title)}${who(x)}`));
    if (sources.length) lines.push('', T('Data from:', 'Sumber data:'), ...sources.map((x) => `• ${esc(x)}`));
    const mine = ms.filter((x) => x.mine).length;
    lines.push('', T(`Add your ${mine} dated item${mine === 1 ? '' : 's'} to ${cfg.google.writeCalendar || 'your calendar'}? Calendar items show up in the morning digest; the full plan stays in Notion.`, `Masukin ${mine} item lo yang ada tanggalnya ke ${cfg.google.writeCalendar || 'kalender lo'}? Yang di kalender muncul di digest pagi; plan lengkapnya tetep di Notion.`));
    return say(lines.join('\n'), { buttons: [btn(T('Yes, mine only', 'Ya, punya gue aja'), { type: 'plan_to_cal', taskId: p.id, only: 'mine' }), btn(T(`Yes, all ${ms.length}`, `Ya, semua ${ms.length}`), { type: 'plan_to_cal', taskId: p.id }), btn(T('Not now', 'Nanti aja'), { type: 'cancel' })] });
  }
  async function planToCalendar(taskId, only) {
    const t = (await store.openTasks()).find((x) => x.id === taskId);
    const plan = t && agreedPlan(t.plan);
    if (!plan) return say(T('That plan is gone or not agreed yet.', 'Plan-nya udah nggak ada atau belum final.'));
    const ids = [];
    const steps = only === 'mine' ? plan.milestones.filter((x) => x.mine) : plan.milestones;
    if (!steps.length) return say(T('None of the steps are marked as yours.', 'Nggak ada langkah yang ditandai punya lo.'));
    for (const x of steps) {
      try {
        const ev = await cal.create(cfg.google.writeCalendar, { title: `${x.mine ? '★ ' : ''}${x.title} · ${t.title}`, date: x.date, start: x.start, end: x.start ? addMinutes(x.start, 60) : null, description: 'Added by Komplot from the agreed plan.' });
        ids.push(ev.id);
      } catch (e) { await say(explain(e, lastLang, { calendarId: cfg.google.writeCalendar, saEmail: cal.email })); break; }
    }
    if (ids.length) await store.updateTask(t.id, { calendarEvents: ids.join(' ') });
    return say(T(`Added ${ids.length} of ${steps.length} steps to the calendar.`, `${ids.length} dari ${steps.length} langkah udah masuk kalender.`));
  }

  // ---------- applications (AG-04, Table D row 3)
  async function proposeStage(it) {
    let apps;
    try { apps = await store.openApps(); } catch (e) { return fail(e); }
    const q = it.target || it.company || it.title;
    const r = resolveApp(q, apps);
    if (r.none) {
      // Already closed with that stage: no change needed, nothing rewritten.
      const closed = await store.allApps().then((all) => resolveApp(q, all.filter((a) => !apps.some((x) => x.id === a.id)))).catch(() => ({ none: true }));
      if (closed.app && it.stage && closed.app.stage === it.stage) return say(T(`"${esc(closed.app.title)}" is already ${it.stage}. No change needed.`, `"${esc(closed.app.title)}" udah ${it.stage}. Nggak perlu diubah.`));
      return say(T(`No open application matches "${esc(q)}". /apps lists them.`, `Nggak ada lamaran aktif yang cocok sama "${esc(q)}". Cek /apps.`));
    }
    if (r.choices) return say(T(`Which one is "${esc(q)}"?`, `"${esc(q)}" itu yang mana?`), { buttons: r.choices.map((a) => btn(a.title.slice(0, 50), { type: 'stage_confirm', id: a.id, title: a.title, from: a.stage, to: it.stage || nextStage(a.stage) })) });
    if (it.stage && r.app.stage === it.stage) return say(T(`"${esc(r.app.title)}" is already ${it.stage}. No change needed.`, `"${esc(r.app.title)}" udah ${it.stage}. Nggak perlu diubah.`));
    return confirmStage(r.app, it.stage || nextStage(r.app.stage));
  }
  // The exact preview of one stage change: every field it touches, old and new (AG-04, AG-06).
  function stageSpec(a, to) {
    const n = now();
    const days = FOLLOW_UP_DAYS[to];
    const followUp = days ? addDays(n.date, days) : null;
    const lines = [T('Change this application?', 'Ubah lamaran ini?'), `• ${esc(a.title)}`, `• Stage: ${a.stage} → <b>${to}</b>`];
    if ((a.followUp || null) !== followUp) lines.push(`• ${T('Next follow-up', 'Follow-up berikutnya')}: ${a.followUp ? pretty(a.followUp) : T('none', 'kosong')} → ${followUp ? pretty(followUp) : T('none', 'kosong')}`);
    lines.push(`• ${T('Last update', 'Last update')}: ${a.lastUpdate ? pretty(a.lastUpdate) : '—'} → ${pretty(n.date)}`);
    return {
      kind: 'stage', title: `${a.title} → ${to}`, text: lines.join('\n'), yes: `${T('Yes', 'Ya')} — ${to}`,
      ops: [{ type: 'stage', id: a.id, title: a.title, from: a.stage, to, patch: { stage: to, lastUpdate: n.date, followUp } }],
      choices: STAGES.filter((s) => s !== to && s !== a.stage).map((s) => ({ label: T(`Change proposal → ${s}`, `Ganti usulan → ${s}`), value: s })),
    };
  }
  // Several "X -> stage" lines at once: one summary, one confirmation for everything that matched cleanly.
  async function proposeStages(updates) {
    if (updates.length === 1) return proposeStage(updates[0]);
    let apps;
    try { apps = await store.openApps(); } catch (e) { return fail(e); }
    const ready = []; const unclear = []; const missing = [];
    for (const u of updates) {
      const r = resolveApp(u.target, apps);
      if (r.app && !ready.some((x) => x.id === r.app.id)) ready.push({ id: r.app.id, title: r.app.title, from: r.app.stage, to: u.stage });
      else if (r.choices) unclear.push({ ...u, choices: r.choices });
      else if (r.none) missing.push(u.target);
    }
    if (ready.length) {
      const n = now();
      const opsList = ready.map((x) => { const a = apps.find((y) => y.id === x.id); const days = FOLLOW_UP_DAYS[x.to]; return { type: 'stage', id: x.id, title: x.title, from: x.from, to: x.to, patch: { stage: x.to, lastUpdate: n.date, followUp: days ? addDays(n.date, days) : null }, oldFollowUp: a?.followUp || null }; });
      const lines = [T(`Change these ${ready.length} applications?`, `Ubah ${ready.length} lamaran ini?`), ...opsList.map((x) => `• ${esc(x.title)}: ${x.from} → ${x.to}${x.oldFollowUp !== x.patch.followUp ? T(` (follow-up ${x.oldFollowUp ? pretty(x.oldFollowUp) : 'none'} → ${x.patch.followUp ? pretty(x.patch.followUp) : 'none'})`, ` (follow-up ${x.oldFollowUp ? pretty(x.oldFollowUp) : 'kosong'} → ${x.patch.followUp ? pretty(x.patch.followUp) : 'kosong'})`) : ''}`)];
      await ops.propose({ kind: 'stages', title: T(`${ready.length} stage changes`, `${ready.length} perubahan stage`), text: lines.join('\n'), yes: T(`Yes — update all ${ready.length}`, `Ya — update ${ready.length}-nya`), ops: opsList });
    }
    for (const u of unclear) await say(T(`Which one is "${esc(u.target)}"? (→ ${u.stage})`, `"${esc(u.target)}" itu yang mana? (→ ${u.stage})`), { buttons: u.choices.map((a) => btn(a.title.slice(0, 50), { type: 'stage_confirm', id: a.id, title: a.title, from: a.stage, to: u.stage })) });
    if (missing.length) await say(T('No open application matches:', 'Nggak ada lamaran aktif yang cocok:') + `\n${missing.map((m) => `• ${esc(m)}`).join('\n')}\n${T('They may already be closed. /apps lists the open ones.', 'Mungkin udah ditutup. Cek /apps buat yang masih aktif.')}`);
  }
  const nextStage = (s) => STAGES[Math.min(STAGES.indexOf(s) + 1, 3)] || 'Online test';
  async function confirmStage(a, to) {
    const full = a.followUp !== undefined && a.lastUpdate !== undefined ? a : (await store.getApp(a.id).catch(() => null)) || a;
    return ops.propose(stageSpec(full, to));
  }

  // ---------- done, delete (Table D rows 2 and 5)
  async function openEverything() {
    const [tasks, road] = await Promise.all([store.openTasks(), store.roadmap().then((r) => r.filter((x) => x.status !== 'Done')).catch(() => [])]);
    return [...tasks, ...road];
  }
  async function proposeDone(it) {
    let items; try { items = await openEverything(); } catch (e) { return fail(e); }
    const hits = bestMatches(it.target || it.title, items, (i) => i.title, 0.5);
    if (!hits.length) return say(T(`Nothing open matches "${esc(it.target || it.title)}". /done shows a list.`, `Nggak ada yang cocok sama "${esc(it.target || it.title)}". Cek /done.`));
    return say(T('Mark this Done?', 'Tandai Done?'), { buttons: [...hits.slice(0, 5).map((i) => btn(`✓ ${i.title.slice(0, 50)}`, { type: 'mark_done', kind: i.kind, id: i.id, title: i.title, statusType: i.statusType })), btn(T('Cancel', 'Batal'), { type: 'cancel' })] });
  }
  async function proposeDelete(it) {
    let items; try { items = [...(await store.openTasks()), ...(await store.openApps())]; } catch (e) { return fail(e); }
    const hits = bestMatches(it.target || it.title, items, (i) => i.title, 0.5);
    if (!hits.length) return say(T(`Nothing matches "${esc(it.target || it.title)}".`, `Nggak ada yang cocok sama "${esc(it.target || it.title)}".`));
    return say(T('Which one should I delete?', 'Mau hapus yang mana?'), { buttons: [...hits.slice(0, 5).map((i) => btn(`🗑 ${i.title.slice(0, 50)}`, { type: 'confirm_delete', kind: i.kind, id: i.id, title: i.title })), btn(T('Cancel', 'Batal'), { type: 'cancel' })] });
  }
  async function pickDone() {
    let items; try { items = await openEverything(); } catch (e) { return fail(e); }
    const n = now();
    const sorted = items.filter((i) => i.kind === 'task' || (i.week && i.week <= addDays(mondayOf(n.date), 6))).sort((a, b) => (a.due || a.week || '9').localeCompare(b.due || b.week || '9')).slice(0, 10);
    if (!sorted.length) return say(T('Nothing open. Suspiciously productive.', 'Semua udah kelar. Produktif banget, curiga.'));
    return say(T('Tap what you finished:', 'Tap yang udah kelar:'), { buttons: sorted.map((i) => btn(`✓ ${i.title.slice(0, 50)}`, { type: 'mark_done', kind: i.kind, id: i.id, title: i.title, statusType: i.statusType, tapped: true })) });
  }

  // ---------- calendar events (Table D rows 6 and 7)
  async function proposeEvent(it) {
    if (!it.date) return say(T(`What date is "${esc(it.title)}"?`, `"${esc(it.title)}" tanggal berapa?`), { forceReply: true, then: { type: 'event_date', it } });
    const ev = { title: it.title, date: it.date, start: it.eventStart, end: it.eventEnd || (it.eventStart ? addMinutes(it.eventStart, 60) : null) };
    const when = ev.start ? `${pretty(ev.date)}, ${ev.start}–${ev.end}` : `${pretty(ev.date)}, ${T('all day', 'seharian')}`;
    return say(T(`Create this event in ${cfg.google.writeCalendar}?\n• ${esc(ev.title)}\n• ${when}`, `Bikin event ini di ${cfg.google.writeCalendar}?\n• ${esc(ev.title)}\n• ${when}`), { buttons: [btn(T('Create', 'Bikin'), { type: 'create_event', ev }), btn(T('Cancel', 'Batal'), { type: 'cancel' })] });
  }
  async function proposeEventChange(it) {
    const n = now();
    const { events, failures } = await readCalendars(cal, cfg.google.readCalendars, n.date, addDays(n.date, 30));
    for (const f of failures) await say(explain(f.error, lastLang, { calendarId: f.id, saEmail: cal.email }));
    const hits = bestMatches(it.target || it.title, events, (e) => e.title, 0.5).slice(0, 5);
    if (!hits.length) return say(T('No event in the next 30 days matches that.', 'Nggak ada event 30 hari ke depan yang cocok.'));
    if (it.intent === 'event_delete') return say(T('Delete which event? This cannot be undone from here.', 'Hapus event yang mana? Ini nggak bisa di-undo dari sini.'), { buttons: [...hits.map((e) => btn(`🗑 ${pretty(e.date, e.start)} ${e.title.slice(0, 30)}`, { type: 'delete_event', ev: e })), btn(T('Cancel', 'Batal'), { type: 'cancel' })] });
    const e = hits[0];
    const patch = { date: it.date || e.date, start: it.eventStart || e.start, end: it.eventEnd || (it.eventStart ? addMinutes(it.eventStart, 60) : e.end), title: e.title };
    return say(T(`Change "${esc(e.title)}"\nfrom ${pretty(e.date, e.start)}\nto ${pretty(patch.date, patch.start)}?`, `Ubah "${esc(e.title)}"\ndari ${pretty(e.date, e.start)}\nke ${pretty(patch.date, patch.start)}?`), { buttons: [btn(T('Yes, change it', 'Ya, ubah'), { type: 'edit_event', ev: e, patch }), btn(T('Cancel', 'Batal'), { type: 'cancel' })] });
  }

  // ---------- buttons
  async function handleCallback(q) {
    await tg.answer(q.id).catch(() => {});
    // Persisted proposals: survive a restart, never run twice (AG-06).
    if (String(q.data).startsWith('pm:')) { try { return await ops.onCallback(q.data); } catch (e) { return fail(e); } }
    const entry = actions.get(q.data);
    if (!entry) return say(T('That button expired. Ask me again.', 'Tombol itu udah kadaluarsa. Minta ulang ya.'));
    actions.delete(q.data);
    const a = entry.action;
    const t = clock().getTime();
    // Buttons that write expire after 10 minutes, like proposals.
    if (WRITE_BUTTONS.has(a.type) && t - entry.at > EXPIRY_MS) return say(T('That confirmation expired after 10 minutes. Nothing changed: ask again.', 'Konfirmasi itu kadaluarsa (10 menit). Nggak ada yang berubah: minta lagi.'));
    try {
      switch (a.type) {
        case 'cancel_plain': return say(T('Okay.', 'Oke.'));
        case 'img_read': return intake.image(a.photo, { source: a.source });
        case 'intake_again': return intake.again(a.id);
        case 'check_op': return checkOp(a.opId, a.fields);
        case 'create_anyway': { const r = await createWithMarker(a.fields); if (r.uncertain) return say(r.text); lastFailed = null; await sayCreated(r.task); return r.task; }
        case 'reopen': return ops.propose({ kind: 'task', title: T(`reopen ${a.title}`, `buka lagi ${a.title}`), text: T(`Reopen "${esc(a.title)}"?\n• Status: Done → Not started`, `Buka lagi "${esc(a.title)}"?\n• Status: Done → Not started`), yes: T('Yes — reopen', 'Ya — buka lagi'), ops: [{ type: 'task_update', id: a.id, title: a.title, patch: { status: 'Not started' }, before: { status: 'Done' } }] });
        case 'rel_menu': return relationMenu(a);
        case 'rel_pick': return relationPick(a);
        case 'rel_next': return relationNext(a);
        case 'rel_choose': return relationFromText(a.rel, a.fixed);
        case 'list_open': return listTasks();
        case 'q_help': return say(T('Ask again when the model is back, or use /today, /week, /tasks, /apps, /career.', 'Tanya lagi pas model-nya balik, atau pake /today, /week, /tasks, /apps, /career.'));
        case 'plan_open': return planner.open(a.date);
        case 'plan_choose': return planner.choose(a.date);
        case 'plan_add': return say(T('Send the tasks, one per line. I will show them for review first.', 'Kirim task-nya, satu per baris. Gue tampilin dulu buat dicek.'), { forceReply: true, then: { type: 'plan_add', date: a.date } });
        case 'plan_carry': return planner.carry(a.from, a.to);
        case 'plan_blocks': return planner.blocks(a.date);
        case 'plan_placeholder': return planner.onPlaceholder(a);
        case 'plan_allday': return planner.onAllDay(a);
        case 'plan_cal': return planner.toCalendar(a.date);
        case 'plan_recap': return planner.recap(a.date);
        case 'tr_event': return travel.pick(a.ev);
        case 'tr_buf': return travel.onBuffer(a);
        case 'ho_draft': { const t0 = await store.getTask(a.id); return t0 ? handoffs.handoff(t0) : say(T('That task is gone.', 'Task-nya udah nggak ada.')); }
        case 'ho_next': { const t0 = await store.getTask(a.id); return t0 ? handoffs.nextSteps(t0) : say(T('That task is gone.', 'Task-nya udah nggak ada.')); }
        case 'ho_save': return handoffs.saveToTask(a);
        case 'make_task_plain': { const r = await createWithMarker({ title: a.title }); if (r.uncertain) return say(r.text); return sayCreated(r.task); }
        case 'cancel': return say(T('Cancelled. Nothing changed.', 'Batal. Nggak ada yang berubah.'));
        case 'create_task': return createTask(a.it);
        case 'create_app': return createApp(a.it);
        case 'road_done': await store.setRoadmapDone(a); return say(T(`Marked the roadmap task "${esc(a.title)}" Done in Notion.`, `Roadmap task "${esc(a.title)}" udah gue tandai Done di Notion.`));
        case 'mark_done':
          if (a.kind === 'roadmap') await store.setRoadmapDone(a);
          else await store.updateTask(a.id, { status: 'Done' });
          return say(T(`"${esc(a.title)}" is Done in Notion. ✓`, `"${esc(a.title)}" udah Done di Notion. ✓`));
        case 'ask_date': return say(T(`New date for "${esc(a.title)}"?`, `Tanggal baru buat "${esc(a.title)}"?`), { forceReply: true, then: { type: 'set_date', kind: a.kind, id: a.id, title: a.title, due: a.due } });
        case 'apply_date': return applyDate(a);
        case 'undo':
          if (t > a.expires) return say(T('Undo ran out after 10 minutes. Ask me to delete it instead.', 'Undo cuma 10 menit. Minta gue hapus aja.'));
          return say(T(`Sure you want to delete "${esc(a.title)}"?`, `Yakin mau hapus "${esc(a.title)}"?`), { buttons: [btn(T('Yes, delete', 'Ya, hapus'), { type: 'delete', kind: a.kind, id: a.id, title: a.title }), btn(T('No, keep it', 'Nggak, simpen'), { type: 'cancel' })] });
        case 'confirm_delete':
          return say(T(`Sure you want to delete "${esc(a.title)}"?`, `Yakin mau hapus "${esc(a.title)}"?`), { buttons: [btn(T('Yes, delete', 'Ya, hapus'), { type: 'delete', kind: a.kind, id: a.id, title: a.title }), btn(T('No, keep it', 'Nggak, simpen'), { type: 'cancel' })] });
        case 'delete': await store.trash(a.id); return say(T(`Deleted "${esc(a.title)}". It sits in Notion's trash for 30 days if you change your mind.`, `"${esc(a.title)}" udah dihapus. Masih ada di trash Notion 30 hari kalau berubah pikiran.`));
        case 'switch_kind': {
          if (t > a.expires) return say(T('Too late to switch, the 10 minutes are over.', 'Udah lewat 10 menit, nggak bisa ganti jenis.'));
          const it = { title: a.item.title, date: a.item.due, time: a.item.time, company: a.item.company || a.item.title, role: a.item.role, area: null };
          await store.trash(a.item.id);
          return a.item.kind === 'task' ? createApp(it) : createTask(it);
        }
        case 'stage_confirm': return confirmStage({ id: a.id, title: a.title, stage: a.from }, a.to);
        case 'apply_stage': {
          const n = now();
          const days = FOLLOW_UP_DAYS[a.to];
          const app = await store.updateApp(a.id, { stage: a.to, lastUpdate: n.date, followUp: days ? addDays(n.date, days) : null });
          // A new interview or test usually needs preparing: offered, never created unasked.
          const offer = ['Interview', 'Online test'].includes(app.stage) ? [btn(T('Create a prep task', 'Bikin task prep'), { type: 'make_task', title: `Prepare ${app.company || app.title} ${app.stage.toLowerCase()}`, due: app.due })] : [];
          return say(T(`"${esc(app.title)}" is now ${app.stage}.${app.followUp ? ` Next follow-up ${pretty(app.followUp)}.` : ''}`, `"${esc(app.title)}" sekarang ${app.stage}.${app.followUp ? ` Follow-up berikutnya ${pretty(app.followUp)}.` : ''}`), { buttons: offer });
        }
        case 'apply_stages': {
          const n = now(); const ok = []; const bad = [];
          for (const x of a.items) {
            const days = FOLLOW_UP_DAYS[x.to];
            try { await store.updateApp(x.id, { stage: x.to, lastUpdate: n.date, followUp: days ? addDays(n.date, days) : null }); ok.push(x); }
            catch (e) { log.error?.(e); bad.push(x); }
          }
          const lines = [T(`Updated ${ok.length} of ${a.items.length} in Notion:`, `${ok.length} dari ${a.items.length} udah keupdate di Notion:`), ...ok.map((x) => `• ${esc(x.title)} → ${x.to}`)];
          if (bad.length) lines.push('', T('Failed, send these again:', 'Gagal, kirim ulang yang ini:'), ...bad.map((x) => `• ${esc(x.title)}`));
          return say(lines.join('\n'));
        }
        case 'brief_for': return askBrief(a);
        case 'plan_for': return askPlan(a);
        case 'plan_to_cal': return planToCalendar(a.taskId, a.only);
        case 'net_done': case 'net_thanks': case 'net_ask': return net.onAction(a);
        case 'app_show': return career.appDetail(a.q);
        case 'career_apply': return career.apply(a.items);
        case 'make_task': { const t0 = await store.createTask({ title: a.title, area: 'Job search', priority: 'Must', due: a.due || null }); return say(T(`Created the task "${esc(t0.title)}"${t0.due ? `, due ${pretty(t0.due)}` : ''}.`, `Task "${esc(t0.title)}" udah dibikin${t0.due ? `, due ${pretty(t0.due)}` : ''}.`)); }
        case 'doc_kind': return pickDocProject(a);
        case 'doc_for': return runDoc(a, { id: a.id, title: a.title, due: a.due });
        case 'doc_new': { const t0 = await store.createTask({ title: a.name, area: 'Coursework' }); await say(T(`Created the project task "${esc(t0.title)}" in Notion.`, `Task project "${esc(t0.title)}" udah dibikin di Notion.`)); return runDoc(a, { id: t0.id, title: t0.title, due: t0.due }); }
        case 'create_event': { const ev = await cal.create(cfg.google.writeCalendar, a.ev); return say(T(`Created "${esc(ev.title)}" on ${pretty(ev.date, ev.start)} in ${cfg.google.writeCalendar}.`, `Event "${esc(ev.title)}" udah dibikin ${pretty(ev.date, ev.start)} di ${cfg.google.writeCalendar}.`)); }
        case 'edit_event': { const ev = await cal.patch(a.ev.calendarId, a.ev.id, a.patch); return say(T(`Moved "${esc(ev.title)}" to ${pretty(ev.date, ev.start)}.`, `"${esc(ev.title)}" udah dipindah ke ${pretty(ev.date, ev.start)}.`)); }
        case 'delete_event': return say(T(`Really delete "${esc(a.ev.title)}" on ${pretty(a.ev.date, a.ev.start)}?`, `Beneran hapus "${esc(a.ev.title)}" ${pretty(a.ev.date, a.ev.start)}?`), { buttons: [btn(T('Yes, delete event', 'Ya, hapus event'), { type: 'delete_event_yes', ev: a.ev }), btn(T('No', 'Nggak'), { type: 'cancel' })] });
        case 'delete_event_yes': await cal.remove(a.ev.calendarId, a.ev.id); return say(T(`Deleted the event "${esc(a.ev.title)}".`, `Event "${esc(a.ev.title)}" udah dihapus.`));
        case 'snooze': {
          const item = a.kind === 'task' ? await store.updateTask(a.id, { remindersSent: [...a.sent, `snooze:${addDays(now().date, 1)}`] }) : await store.updateApp(a.id, { remindersSent: [...a.sent, `snooze:${addDays(now().date, 1)}`] });
          return say(T(`Snoozed "${esc(item.title)}" until tomorrow ${cfg.times.reminder}.`, `"${esc(item.title)}" di-snooze sampai besok ${cfg.times.reminder}.`));
        }
        default: return say(T('That button does nothing any more.', 'Tombol itu udah nggak kepake.'));
      }
    } catch (e) { return fail(e, { calendarId: a.ev?.calendarId || cfg.google.writeCalendar, saEmail: cal?.email }); }
  }

  // ---------- lists
  async function listTasks() {
    let tasks; try { tasks = await store.openTasks(); } catch (e) { return fail(e); }
    if (!tasks.length) return say(T('No open tasks.', 'Nggak ada task yang terbuka.'));
    tasks.sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
    return say(tasks.slice(0, 30).map((t) => `• ${t.due ? pretty(t.due, t.time) : T('no date', 'tanpa tanggal')}: ${esc(t.title)}${t.area ? ` [${t.area}]` : ''}`).join('\n') + (tasks.length > 30 ? `\n…${tasks.length - 30} more` : ''));
  }
  async function listApps() {
    let apps; try { apps = await store.openApps(); } catch (e) { return fail(e); }
    if (!apps.length) return say(T('No open applications.', 'Nggak ada lamaran aktif.'));
    apps.sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999') || (a.appliedOn || '').localeCompare(b.appliedOn || ''));
    const lines = apps.slice(0, 25).map((a) => `• ${esc(a.title)} · ${a.stage}${a.due ? ` · ${T('deadline', 'deadline')} ${pretty(a.due)}` : ''}`);
    return say(`<b>${T('Open applications', 'Lamaran aktif')} (${apps.length})</b>\n${lines.join('\n')}${apps.length > 25 ? `\n…${apps.length - 25} more` : ''}\n\n${T('Update by writing e.g. "AIB grad risk -> interview", several lines at once is fine. /apps stale lists the ones gone quiet.', 'Update dengan nulis misalnya "AIB grad risk -> interview", boleh beberapa baris sekaligus. /apps stale buat yang udah lama nggak ada kabar.')}`);
  }
  async function listStale() {
    let apps; try { apps = await store.openApps(); } catch (e) { return fail(e); }
    const { stale } = appsNeedingAttention(apps, now().date, cfg.followUpIdleDays);
    if (!stale.length) return say(T('No stale applications.', 'Nggak ada lamaran yang basi.'));
    const lines = stale.slice(0, 40).map((x) => `• ${esc(x.a.title)} · ${x.days}d`);
    return say(`<b>${T(`No news for ${cfg.followUpIdleDays}+ days`, `Tanpa kabar ${cfg.followUpIdleDays}+ hari`)} (${stale.length})</b>\n${lines.join('\n')}${stale.length > 40 ? `\n…${stale.length - 40} more` : ''}\n\n${T('Close several at once, one per line:\nApplegreen -> rejected\nBDO Ireland -> withdrawn', 'Tutup beberapa sekaligus, satu per baris:\nApplegreen -> rejected\nBDO Ireland -> withdrawn')}`);
  }
  async function sendWeek() {
    const n = now(); const end = addDays(n.date, 7);
    const { events, failures } = await readCalendars(cal, cfg.google.readCalendars, n.date, end);
    let tasks = []; let apps = [];
    try { [tasks, apps] = await Promise.all([store.openTasks(), store.openApps()]); } catch (e) { return fail(e); }
    const byDay = new Map();
    const add = (date, line) => { if (!byDay.has(date)) byDay.set(date, []); byDay.get(date).push(line); };
    for (const e of events) add(e.date, `📅 ${e.allDay ? T('all day', 'seharian') : e.start} ${esc(e.title)}`);
    for (const t of tasks) if (t.due && t.due <= end) add(t.due < n.date ? n.date : t.due, `${t.due < n.date ? '🔥' : '•'} ${esc(t.title)}${t.due < n.date ? T(` (late since ${pretty(t.due)})`, ` (telat sejak ${pretty(t.due)})`) : ''}`);
    for (const a of apps) if (a.due && a.due >= n.date && a.due <= end) add(a.due, `💼 ${esc(a.title)} deadline`);
    const days = [...byDay.keys()].sort();
    const lines = [`<b>${T('Next 7 days', '7 hari ke depan')}</b>`];
    for (const d of days) lines.push('', `<b>${pretty(d)}</b>`, ...byDay.get(d).slice(0, 12));
    if (!days.length) lines.push(T('Nothing in the next 7 days.', 'Kosong 7 hari ke depan.'));
    for (const f of failures) lines.push('', '📅 ' + explain(f.error, lastLang, { calendarId: f.id, saEmail: cal.email }));
    return say(lines.join('\n'));
  }

  // ---------- part-time shifts (Q-07)
  async function logShift(arg) {
    if (!arg) return say(T('Usage: /shift IKEA 5h tomorrow 14.50/h', 'Cara pakai: /shift IKEA 5 jam besok 14.50/jam'));
    const n = now();
    const d = readDate(arg, n.date);
    const hours = Number((arg.match(/(\d+(?:[.,]\d+)?)\s*(?:h|hrs?|hours?|jam)\b/i) || [])[1]?.replace(',', '.')) || null;
    const rate = Number((arg.match(/(\d+(?:[.,]\d+)?)\s*\/\s*(?:h|hr|hour|jam)/i) || [])[1]?.replace(',', '.')) || null;
    const employer = arg.split(/\s+/)[0];
    try {
      await store.createShift({ title: `${employer} ${d.date || n.date}`, employer, date: d.date || n.date, hours, rate });
      return say(T(`Logged a shift: ${esc(employer)}, ${pretty(d.date || n.date)}, ${hours ?? '?'} h${rate ? ` at €${rate}/h` : ''}.`, `Shift kecatat: ${esc(employer)}, ${pretty(d.date || n.date)}, ${hours ?? '?'} jam${rate ? ` @ €${rate}/jam` : ''}.`));
    } catch (e) { return fail(e); }
  }

  // ---------- scheduled messages
  async function gather(from, to) {
    const { events, failures } = await readCalendars(cal, cfg.google.readCalendars, from, to);
    const [all, apps, roadmap] = await Promise.all([store.allTasks ? store.allTasks() : store.openTasks(), store.openApps(), store.roadmap().catch(() => [])]);
    const byId = new Map(all.map((t) => [t.id, t]));
    // Blocked work keeps its rank; the line says what holds it (AG-09).
    const tasks = all.filter((t) => t.status !== 'Done').map((t) => { const b = blockedInfo(t, byId); return b.blocked ? { ...t, blockedLabel: b.label } : t; });
    const networking = store.networking ? await store.networking().catch(() => []) : [];
    return { events, calFailures: failures, tasks, apps, roadmap, net: networking, followUps: followUpLines(networking, from) };
  }
  async function sendDigest({ manual = false } = {}) {
    const n = now();
    if (!manual) lastLang = (await mode()) === 'auto' ? lastLang : await mode();
    let data;
    try { data = await gather(n.date, addDays(n.date, 1)); } catch (e) { return fail(e); }
    let usageWarning = '';
    if (llm.enabled) { const u = llm.usage(); if (u.quotaErrors || (u.limit && u.calls >= 0.8 * u.limit)) usageWarning = usageNote(u, lastLang); }
    const { text, buttons } = buildDigest({ ...data, today: n.date, lang: lastLang, seed: Number(n.date.slice(-2)), idleDays: cfg.followUpIdleDays, saEmail: cal.email, usageWarning });
    if (flags.planning) {
      const has = await store.getState(planKey(n.date)).then((r) => !!parsePlanJSON(r, n.date)?.items.length).catch(() => false);
      buttons.push({ text: has ? T("Review today's plan", 'Cek plan hari ini') : T('Plan today', 'Plan hari ini'), action: { type: 'plan_open', date: n.date } });
    }
    await say(text, { buttons: buttons.map((b) => btn(b.text, b.action)) });
  }
  async function sendReview(kind) {
    const n = now();
    let data;
    try { data = await gather(n.date, addDays(n.date, 8)); data.doneThisWeek = await store.tasksDoneSince(mondayOf(n.date)); } catch (e) { return fail(e); }
    await say(buildReview(kind, { ...data, today: n.date, lang: lastLang, seed: weekdayOf(n.date) }));
  }
  async function sendReminder({ item, key, daysLeft }) {
    const when = daysLeft === 0 ? T('today', 'hari ini') : daysLeft === 1 ? T('tomorrow', 'besok') : T(`in ${daysLeft} days`, `${daysLeft} hari lagi`);
    const label = item.kind === 'app' ? T('Application deadline', 'Deadline lamaran') : T('Due', 'Deadline');
    const sent = [...(item.remindersSent || []), key];
    // Record first, then send: a crash between the two loses one reminder instead of sending it twice.
    if (item.kind === 'task') await store.updateTask(item.id, { remindersSent: sent }); else await store.updateApp(item.id, { remindersSent: sent });
    const buttons = [btn(T('Snooze 1 day', 'Snooze 1 hari'), { type: 'snooze', kind: item.kind, id: item.id, sent }), btn(T('Move date', 'Pindah tanggal'), { type: 'ask_date', kind: item.kind, id: item.id, title: item.title, due: item.due })];
    if (item.kind === 'task') buttons.unshift(btn('Done ✓', { type: 'mark_done', kind: 'task', id: item.id, title: item.title, tapped: true }));
    await say(`⏰ ${label} ${when} (${pretty(item.due, item.time)}): <b>${esc(item.title)}</b>`, { buttons });
  }

  return { handleUpdate, sendDigest, sendReview, sendReminder, capture, travelTick: () => travel.tick(), _pending: pending, _actions: actions, _ops: ops, lang: () => lastLang };
}

function addMinutes(hhmm, mins) {
  const [h, m] = hhmm.split(':').map(Number);
  const t = Math.min(h * 60 + m + mins, 23 * 60 + 59);
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

const HELP = {
  en: `<b>Komplot</b>, your PM partner. Just write what you need, e.g.
• "submit derivatives group report friday"
• "applied AIB grad risk, deadline 30 nov"
• "AIB grad risk: online test done"
• "done with M1 notebook"

Commands
/today digest now · /week next 7 days
/tasks open tasks · /apps open applications
/done tick things off · /add force a task
/brief send a project brief · /plan save the agreed timeline
/shift log a part-time shift · /usage model usage
/net log who you met · /prep what to ask next · /followups
/career what matters now · /app company · /people name
/lang en | id | auto · /retry last failed capture

Also in plain words:
• "plan today" · "recap" · "done 2, 4" · "task 3 🙂" · "move unfinished to tomorrow"
• "Review figures itu prerequisite buat Submit report" · "python project -> nunggu Alex"
• "bikinin prompt buat claude econometrics" · "next steps test plan"
• "when should I leave for &lt;event&gt;"
• paste a report or send a screenshot of your task list: I show every line before saving

Every change to something that already exists asks for a Yes tap; typed "yes" never counts.
Files: send meeting notes or a project brief as PDF or Word (.docx) and I ask which project it is for.`,
  id: `<b>Komplot</b>, partner PM lo. Tulis aja, contoh:
• "submit derivatives group report jumat"
• "applied AIB grad risk, deadline 30 nov"
• "AIB grad risk: online test done"
• "M1 notebook udah kelar"

Command
/today digest sekarang · /week 7 hari ke depan
/tasks task terbuka · /apps lamaran aktif
/done centang yang kelar · /add paksa jadi task
/brief kirim brief project · /plan simpen timeline final
/shift catat shift part-time · /usage pemakaian model
/net catat ketemu siapa · /prep mau nanya apa · /followups
/career yang penting sekarang · /app company · /people nama
/lang en | id | auto · /retry ulang capture yang gagal

Bisa juga pake kalimat biasa:
• "plan hari ini" · "recap" · "done 2, 4" · "task 3 🙂" · "pindahin yang belum kelar ke besok"
• "Review figures itu prerequisite buat Submit report" · "python project -> nunggu Alex"
• "bikinin prompt buat claude econometrics" · "next steps test plan"
• "kapan gw harus berangkat ke &lt;event&gt;"
• paste laporan atau kirim screenshot task list: semua baris gue tampilin dulu sebelum disimpen

Semua perubahan ke data yang udah ada minta tap Yes; ketik "ya" nggak dihitung.
File: kirim notulen meeting atau brief project (PDF atau Word .docx), nanti gue tanya buat project yang mana.`,
};
