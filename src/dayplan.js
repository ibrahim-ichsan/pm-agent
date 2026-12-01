// Daily planning conversation (PRD v0.4 AG-12, AG-07 recap). Checklist first, then optional time blocks.
// Reads both configured calendars every time; never assumes a workday, a duration or a deadline.
import { addDays, pretty } from './dates.js';
import { readCalendars } from './calendar.js';
import { rank } from './priority.js';
import { blockedInfo } from './relations.js';
import {
  planKey, emptyPlan, parsePlanJSON, nextRev, checklistMessages, busy, conflicts, allocate, readWindows, readDurations,
  readNumbers, readProgress, recap as buildRecap, OBS, PLACEHOLDER, ROWS_PER_MESSAGE,
} from './planner.js';

export function createPlanner(ctx) {
  const { cfg, store, cal, say, btn, T, esc, now, fail, ops } = ctx;
  const drafts = new Map(); // date -> { windows, breaks, minutes, placeholders, allDayBlocks, allDayAsked }: inputs before a Yes

  async function load(date) { return parsePlanJSON(await store.getState(planKey(date)), date); }
  async function tasksById() { const all = await store.allTasks(); return { all, byId: new Map(all.map((t) => [t.id, t])) }; }
  const blockedOf = (byId) => (t) => blockedInfo(t, byId);

  // The plan_save operation: exact before/after, checked against the stored revision before writing.
  function saveOp(date, before, after, title) {
    return { type: 'plan_save', key: planKey(date), date, beforeRev: before ? before.rev : null, value: after, title };
  }

  async function open(date = now().date) {
    let plan; let all; let byId;
    try { plan = await load(date); ({ all, byId } = await tasksById()); } catch (e) { return fail(e); }
    const { events, failures } = await readCalendars(cal, cfg.google.readCalendars, date, addDays(date, 1));
    const lines = [`<b>${T('Plan', 'Plan')} · ${pretty(date)}</b>`];
    const timed = events.filter((e) => !e.allDay && e.date === date);
    const allDay = events.filter((e) => e.allDay && e.date <= date && (e.endDate || addDays(e.date, 1)) > date);
    lines.push('', `<b>${T('Commitments', 'Jadwal')}</b>`);
    if (!timed.length && !allDay.length) lines.push(failures.length ? T('None found in the calendars I could read.', 'Nggak ada di kalender yang kebaca.') : T('Nothing on either calendar.', 'Kosong di dua kalender.'));
    for (const e of allDay) lines.push(`• ${T('All day', 'Seharian')}: ${esc(e.title)}`);
    for (const e of timed) lines.push(`• ${e.start}–${e.end} ${esc(e.title)}${e.location ? ` · ${esc(e.location)}` : ''}`);
    for (const [a, b] of conflicts(events, date)) lines.push(`⚠️ ${T('Overlap', 'Bentrok')}: ${esc(a.title)} / ${esc(b.title)}`);
    for (const f of failures) lines.push(`📅 ${T(`Calendar ${f.id} could not be read, so free time is not known.`, `Kalender ${f.id} nggak kebaca, jadi waktu kosong belum pasti.`)}`);
    // Existing top three, untouched, blocked ones labelled.
    const open = all.filter((t) => t.status !== 'Done');
    const top = rank({ tasks: open, apps: [], net: [], events, today: date }).slice(0, 3);
    if (top.length) lines.push('', `<b>${T('Top priorities (unchanged ranking)', 'Prioritas utama (ranking tetap)')}</b>`, ...top.map((x, i) => { const b = byId.get(x.id) && blockedInfo(byId.get(x.id), byId); return `${i + 1}. ${esc(x.title)} — ${esc(x.why)}${b?.blocked ? ` · ⛔ ${T('blocked', 'keblok')}: ${esc(b.label)}` : ''}`; }));
    const buttons = [btn(T('Choose existing tasks', 'Pilih task yang ada'), { type: 'plan_choose', date }), btn(T('Add tasks', 'Tambah task'), { type: 'plan_add', date })];
    const prev = await load(addDays(date, -1)).catch(() => null);
    if (prev && prev.items.some((it) => byId.get(it.id)?.status !== 'Done')) buttons.push(btn(T('Review unfinished from yesterday', 'Cek yang belum kelar kemarin'), { type: 'plan_carry', from: addDays(date, -1), to: date }));
    if (plan?.items.length) {
      buttons.push(btn(T('Arrange time blocks', 'Atur blok waktu'), { type: 'plan_blocks', date }));
      if (plan.blocks.length) buttons.push(btn(T('Add blocks to calendar', 'Masukin blok ke kalender'), { type: 'plan_cal', date }));
      buttons.push(btn(T('Recap', 'Recap'), { type: 'plan_recap', date }));
    }
    await say(lines.join('\n'));
    if (plan?.items.length) {
      const stale = staleNotes(plan, events, byId);
      const msgs = checklistMessages(plan, byId, { blockedOf: blockedOf(byId), T, esc });
      for (let i = 0; i < msgs.length; i++) await say(`${i === 0 ? `<b>${T('Your checklist', 'Checklist lo')} (rev ${plan.rev})</b>\n` : `<b>${T('Checklist, continued', 'Checklist, lanjutan')} (${i + 1}/${msgs.length})</b>\n`}${msgs[i]}${i === msgs.length - 1 && stale.length ? `\n\n${stale.join('\n')}` : ''}`, i === msgs.length - 1 ? { buttons } : {});
      const missed = (await alertsFor(date)).filter((a) => ['missed', 'cancelled'].includes(a.status));
      for (const a of missed) await say(a.status === 'missed' ? T(`Missed departure alert: ${esc(a.title)} (leave at ${a.departTime}). It was not sent late.`, `Alert berangkat kelewat: ${esc(a.title)} (berangkat ${a.departTime}). Nggak dikirim telat.`) : T(`${esc(a.title)} was cancelled, so its departure alert is off.`, `${esc(a.title)} dibatalin, jadi alert berangkatnya mati.`));
      return;
    }
    return say(T('No checklist yet. What do you want to work on? Saving a checklist never changes a due date.', 'Belum ada checklist. Mau ngerjain apa aja? Nyimpen checklist nggak ngubah deadline apa pun.'), { buttons });
  }
  async function alertsFor(date) {
    const keys = await store.stateKeys?.('alert:').catch(() => []) || [];
    const out = [];
    for (const k of keys) { try { const a = JSON.parse((await store.getState(k)) || 'null'); if (a && a.date === date) out.push(a); } catch { /* skip */ } }
    return out;
  }
  function staleNotes(plan, events, byId) {
    const out = [];
    for (const b of plan.blocks || []) {
      if (!b.eventId) continue;
      const ev = events.find((e) => e.id === b.eventId);
      if (!ev) out.push(T(`⚠️ The calendar block for "${esc(byId.get(b.id)?.title || '')}" is gone from the calendar. Review the plan.`, `⚠️ Blok kalender "${esc(byId.get(b.id)?.title || '')}" udah nggak ada di kalender. Cek ulang plan-nya.`));
      else if (ev.start !== b.start || ev.end !== b.end) out.push(T(`⚠️ "${esc(ev.title)}" moved to ${ev.start}–${ev.end}; the plan says ${b.start}–${b.end}. This slot is stale; review it.`, `⚠️ "${esc(ev.title)}" pindah ke ${ev.start}–${ev.end}; plan bilang ${b.start}–${b.end}. Slot ini basi; cek ulang.`));
    }
    for (const it of plan.items) if (byId.get(it.id)?.status === 'Done' && (plan.blocks || []).some((b) => b.id === it.id)) out.push(T(`⚠️ "${esc(byId.get(it.id).title)}" is Done but still has a slot.`, `⚠️ "${esc(byId.get(it.id).title)}" udah Done tapi masih punya slot.`));
    return out;
  }

  // Step 3: choose from open tasks, ranked first, then by title. Numbers are replied, not tapped, so 20+ is fine.
  async function choose(date) {
    let plan; let all; let byId;
    try { plan = (await load(date)) || emptyPlan(date); ({ all, byId } = await tasksById()); } catch (e) { return fail(e); }
    const inPlan = new Set(plan.items.map((x) => x.id));
    const open = all.filter((t) => t.status !== 'Done' && !inPlan.has(t.id));
    const score = new Map(rank({ tasks: open, apps: [], net: [], events: [], today: date }).map((x) => [x.id, x.score]));
    open.sort((a, b) => (score.get(b.id) || 0) - (score.get(a.id) || 0) || a.title.localeCompare(b.title) || String(a.id).localeCompare(String(b.id)));
    if (!open.length) return say(T('No other open tasks. Add new ones instead.', 'Nggak ada task terbuka lain. Tambah yang baru aja.'), { buttons: [btn(T('Add tasks', 'Tambah task'), { type: 'plan_add', date })] });
    const list = open.slice(0, 30);
    for (let i = 0; i < list.length; i += ROWS_PER_MESSAGE) {
      const chunk = list.slice(i, i + ROWS_PER_MESSAGE).map((t, j) => { const b = blockedInfo(t, byId); return `${i + j + 1}. ${esc(t.title)}${t.due ? ` · due ${pretty(t.due)}` : ''}${b.blocked ? ' · ⛔' : ''}`; }).join('\n');
      const last = i + ROWS_PER_MESSAGE >= list.length;
      await say(`${i ? '' : `<b>${T('Open tasks', 'Task terbuka')}</b>\n`}${chunk}${last ? `\n\n${T('Reply with the numbers to put on the checklist, e.g. 1,3,5.', 'Reply pake nomornya buat masuk checklist, contoh 1,3,5.')}` : ''}`, last ? { forceReply: true, then: { type: 'plan_pick', date, ids: list.map((t) => t.id) } } : {});
    }
  }
  async function picked(p, text) {
    const nums = readNumbers(text).filter((n) => n >= 1 && n <= p.ids.length);
    if (!nums.length) return say(T('No valid numbers there. Nothing changed.', 'Nggak ada nomor yang valid. Nggak ada yang berubah.'));
    return proposeItems(p.date, nums.map((n) => ({ id: p.ids[n - 1] })), T('Add to the checklist', 'Tambah ke checklist'));
  }
  // Shows the whole resulting checklist and saves it only after Yes.
  async function proposeItems(date, add, why, { from } = {}) {
    let plan; let byId;
    try { plan = await load(date); ({ byId } = await tasksById()); } catch (e) { return fail(e); }
    const base = plan || emptyPlan(date);
    const have = new Set(base.items.map((x) => x.id));
    const items = [...base.items, ...add.filter((x) => !have.has(x.id)).map((x) => ({ id: x.id, title: byId.get(x.id)?.title || x.title || '', group: x.group || '' }))];
    const after = nextRev({ ...base, items }, why, now().date);
    const rows = items.map((x, i) => `${i + 1}. ${esc(byId.get(x.id)?.title || x.title)}`);
    const text = [`<b>${why} · ${pretty(date)}</b>`, ...rows, '', T('Saving stores the checklist only: no due date changes, no calendar events.', 'Yang disimpen cuma checklist-nya: deadline nggak berubah, nggak ada event kalender.')];
    if (from) text.push(T(`Due dates stay as they are; "${pretty(from)}" keeps its plan history.`, `Deadline tetep; plan "${pretty(from)}" tetep ada history-nya.`));
    return ops.propose({ kind: 'plan', title: T(`checklist for ${pretty(date)}`, `checklist ${pretty(date)}`), text: text.join('\n'), yes: T('Yes — save checklist', 'Ya — simpen checklist'), ops: [saveOp(date, plan, after, T(`Checklist for ${pretty(date)} saved (${items.length} item${items.length === 1 ? '' : 's'})`, `Checklist ${pretty(date)} kesimpen (${items.length} item)`))] });
  }
  async function carry(from, to) {
    let src; let byId;
    try { src = await load(from); ({ byId } = await tasksById()); } catch (e) { return fail(e); }
    const left = (src?.items || []).filter((it) => byId.get(it.id) && byId.get(it.id).status !== 'Done');
    if (!left.length) return say(T(`Nothing unfinished on ${pretty(from)}.`, `Nggak ada yang belum kelar di ${pretty(from)}.`));
    return proposeItems(to, left, T(`Move unfinished to ${pretty(to)}`, `Pindahin yang belum kelar ke ${pretty(to)}`), { from });
  }

  // Time blocks: ask what is missing, one thing at a time, then allocate on a fresh calendar read.
  async function blocks(date) {
    let plan;
    try { plan = await load(date); } catch (e) { return fail(e); }
    if (!plan?.items.length) return say(T('Save a checklist first.', 'Simpen checklist dulu.'));
    const d = drafts.get(date) || { windows: plan.windows || [], breaks: plan.breaks || [], minutes: { ...(plan.minutes || {}) }, placeholders: [...(plan.placeholders || [])], allDayBlocks: [...(plan.allDayBlocks || [])], allDayAsked: [...(plan.allDayAsked || [])] };
    drafts.set(date, d);
    if (!d.windows.length) return say(T('Which hours can you work, and any breaks? e.g. "13:00-17:00, break 15:00-15:30". I do not assume a workday.', 'Jam berapa aja lo bisa kerja, ada break? Contoh "13:00-17:00, break 15:00-15:30". Gue nggak nebak jam kerja lo.'), { forceReply: true, then: { type: 'plan_windows', date } });
    const { byId } = await tasksById();
    const missing = plan.items.filter((it) => !(d.minutes[it.id] > 0) && byId.get(it.id)?.status !== 'Done' && !blockedInfo(byId.get(it.id) || {}, byId).blocked);
    if (missing.length) {
      const rows = missing.map((it) => `${plan.items.indexOf(it) + 1}. ${esc(byId.get(it.id)?.title || it.title)}`);
      return say([T('How long does each take? Reply like "1 60, 3 30m, 4 1.5h" (numbers from the checklist).', 'Masing-masing butuh berapa lama? Reply kayak "1 60, 3 30m, 4 1.5h" (nomor dari checklist).'), ...rows].join('\n'), {
        buttons: [btn(T(`Use a 30-minute placeholder for these`, `Pake placeholder 30 menit buat ini`), { type: 'plan_placeholder', date, ids: missing.map((x) => x.id) })],
      }).then(() => say(T('Or reply here with durations.', 'Atau reply di sini pake durasinya.'), { forceReply: true, then: { type: 'plan_minutes', date } }));
    }
    const { events, failures } = await readCalendars(cal, cfg.google.readCalendars, date, addDays(date, 1));
    if (failures.length) return say(T(`I could not read ${failures.map((f) => f.id).join(', ')}, so I will not place blocks: free time is not known. The checklist still stands.`, `Gue nggak bisa baca ${failures.map((f) => f.id).join(', ')}, jadi gue nggak naruh blok: waktu kosong belum pasti. Checklist tetep aman.`));
    const unasked = events.filter((e) => e.allDay && e.date <= date && (e.endDate || addDays(e.date, 1)) > date && !d.allDayAsked.includes(e.id || e.title));
    if (unasked.length) {
      const e = unasked[0];
      return say(T(`"${esc(e.title)}" is an all-day entry. Does it stop you working today?`, `"${esc(e.title)}" itu event seharian. Bikin lo nggak bisa kerja hari ini?`), { buttons: [btn(T('Yes, it blocks work', 'Iya, ngeblok'), { type: 'plan_allday', date, id: e.id || e.title, blocks: true }), btn(T('No, just a note', 'Nggak, cuma catatan'), { type: 'plan_allday', date, id: e.id || e.title, blocks: false })] });
    }
    const alerts = await alertsFor(date);
    const travel = alerts.filter((a) => a.status === 'approved').map((a) => [toMinSafe(a.departTime), toMinSafe(a.start)]);
    const items = plan.items.map((it) => ({ id: it.id, minutes: d.minutes[it.id] || null, blocked: blockedInfo(byId.get(it.id) || {}, byId).blocked || byId.get(it.id)?.status === 'Done' }));
    const res = allocate(items, { windows: d.windows, breaks: d.breaks, busy: [...busy(events, date, { allDayBlocks: d.allDayBlocks }), ...travel] });
    const after = nextRev({ ...plan, windows: d.windows, breaks: d.breaks, minutes: d.minutes, placeholders: d.placeholders, allDayBlocks: d.allDayBlocks, allDayAsked: d.allDayAsked, blocks: res.blocks.map((b) => ({ ...b, eventId: (plan.blocks || []).find((x) => x.id === b.id && x.start === b.start && x.end === b.end)?.eventId || null })) }, 'time blocks', now().date);
    const name = (id) => esc(byId.get(id)?.title || '');
    const text = [`<b>${T('Proposed time blocks', 'Usulan blok waktu')} · ${pretty(date)}</b>`, T(`Work windows: ${d.windows.map((w) => `${w.start}–${w.end}`).join(', ')}${d.breaks.length ? `; breaks ${d.breaks.map((w) => `${w.start}–${w.end}`).join(', ')}` : ''}`, `Jam kerja: ${d.windows.map((w) => `${w.start}–${w.end}`).join(', ')}${d.breaks.length ? `; break ${d.breaks.map((w) => `${w.start}–${w.end}`).join(', ')}` : ''}`)];
    const fixed = events.filter((e) => !e.allDay && e.date === date);
    if (fixed.length) text.push(T('Fixed:', 'Fix:'), ...fixed.map((e) => `• ${e.start}–${e.end} ${esc(e.title)}`));
    for (const a of alerts.filter((x) => x.status === 'approved')) text.push(`• ${a.departTime}–${a.start} ${T('travel to', 'jalan ke')} ${esc(a.title)}`);
    text.push(T('Slots (in checklist order):', 'Slot (urut checklist):'), ...res.blocks.map((b) => `• ${b.start}–${b.end} ${name(b.id)}${d.placeholders.includes(b.id) ? T(' (30-min placeholder)', ' (placeholder 30 menit)') : ''}`));
    if (res.unallocated.length) text.push(T('Does not fit (not split, no deadline moved):', 'Nggak muat (nggak dipecah, deadline nggak digeser):'), ...res.unallocated.map((id) => `• ${name(id)} (${d.minutes[id]}m)`));
    if (res.blocked.length) text.push(T('Blocked, kept off the slots:', 'Keblok, nggak dikasih slot:'), ...res.blocked.map((id) => `• ${name(id)}`));
    if (res.unknown.length) text.push(T('No duration yet:', 'Belum ada durasi:'), ...res.unknown.map((id) => `• ${name(id)}`));
    text.push('', T('Saving keeps these in the plan only. Calendar is a separate step.', 'Disimpen di plan aja. Masuk kalender itu langkah terpisah.'));
    drafts.delete(date);
    return ops.propose({ kind: 'plan', title: T('time blocks', 'blok waktu'), text: text.join('\n'), yes: T('Yes — save time blocks', 'Ya — simpen blok waktu'), ops: [saveOp(date, plan, after, T(`Time blocks for ${pretty(date)} saved`, `Blok waktu ${pretty(date)} kesimpen`))] });
  }
  const toMinSafe = (hhmm) => { const [h, m] = String(hhmm || '00:00').split(':').map(Number); return h * 60 + m; };
  async function onWindows(p, text) {
    const r = readWindows(text);
    if (!r.windows.length) return say(T('I could not read a time range. Try "13:00-17:00".', 'Gue nggak nemu rentang jam. Coba "13:00-17:00".'), { forceReply: true, then: p });
    const d = drafts.get(p.date) || { minutes: {}, placeholders: [], allDayBlocks: [], allDayAsked: [] };
    drafts.set(p.date, { ...d, windows: r.windows, breaks: r.breaks });
    return blocks(p.date);
  }
  async function onMinutes(p, text) {
    const plan = await load(p.date);
    const d = drafts.get(p.date); if (!plan || !d) return blocks(p.date);
    const m = readDurations(text);
    for (const [n, mins] of Object.entries(m)) { const it = plan.items[Number(n) - 1]; if (it) { d.minutes[it.id] = mins; d.placeholders = d.placeholders.filter((x) => x !== it.id); } }
    return blocks(p.date);
  }
  async function onPlaceholder(a) {
    const d = drafts.get(a.date); if (!d) return blocks(a.date);
    for (const id of a.ids) if (!(d.minutes[id] > 0)) { d.minutes[id] = PLACEHOLDER; d.placeholders.push(id); }
    return blocks(a.date);
  }
  async function onAllDay(a) {
    const d = drafts.get(a.date); if (!d) return blocks(a.date);
    d.allDayAsked.push(a.id); if (a.blocks) d.allDayBlocks.push(a.id);
    return blocks(a.date);
  }

  // Calendar: a separate preview with every event; linked events are never created twice.
  async function toCalendar(date) {
    let plan; let byId;
    try { plan = await load(date); ({ byId } = await tasksById()); } catch (e) { return fail(e); }
    const todo = (plan?.blocks || []).filter((b) => !b.eventId);
    if (!todo.length) return say(T('Every block is already on the calendar. Nothing to add.', 'Semua blok udah di kalender. Nggak ada yang ditambah.'));
    const evs = todo.map((b) => ({ title: `★ ${byId.get(b.id)?.title || ''}`, date, start: b.start, end: b.end, blockId: b.id }));
    const text = [T(`Add ${evs.length} event${evs.length === 1 ? '' : 's'} to ${cfg.google.writeCalendar}?`, `Tambah ${evs.length} event ke ${cfg.google.writeCalendar}?`), ...evs.map((e) => `• ${esc(e.title)} · ${pretty(date)} ${e.start}–${e.end}`)];
    return ops.propose({ kind: 'plan', title: T('calendar blocks', 'blok kalender'), text: text.join('\n'), yes: T('Yes — add to calendar', 'Ya — masukin kalender'), ops: [...evs.map((e) => ({ type: 'cal_create', calendarId: cfg.google.writeCalendar, ev: { title: e.title, date, start: e.start, end: e.end, description: 'Time block from the Komplot daily plan.' }, ref: `ev:${e.blockId}`, title: `${e.title} ${e.start}–${e.end}` })), { type: 'plan_link', key: planKey(date), date, title: T('Linked the events to the plan', 'Event udah ditautin ke plan') }] });
  }

  // "done 2, 4", "task 2 🙂": preview, then Yes. Observations live in the plan; only an explicit done changes Status.
  async function progress(text, date = now().date) {
    const marks = readProgress(text);
    if (!marks) return false;
    let plan; let byId;
    try { plan = await load(date); if (!plan?.items.length) return false; ({ byId } = await tasksById()); } catch (e) { return fail(e); }
    const bad = marks.filter((m) => !plan.items[m.n - 1]);
    if (bad.length) return say(T(`Today's checklist has no number ${bad.map((b) => b.n).join(', ')}. Nothing changed.`, `Checklist hari ini nggak punya nomor ${bad.map((b) => b.n).join(', ')}. Nggak ada yang berubah.`));
    const at = now();
    const obs = marks.map((m) => ({ id: plan.items[m.n - 1].id, status: m.status, date, at: `${at.date} ${at.time}` }));
    const after = nextRev({ ...plan, obs: [...(plan.obs || []), ...obs] }, 'progress', at.date);
    const lines = [`<b>${T('Progress', 'Progress')} · ${pretty(date)}</b>`];
    const opsList = [];
    for (const m of marks) {
      const t = byId.get(plan.items[m.n - 1].id);
      if (m.status === 'done') {
        lines.push(`• ${esc(t?.title || '')}: Status ${t?.status || '?'} → Done, ${T('plus a dated note', 'plus catatan bertanggal')}`);
        if (t && t.status !== 'Done') opsList.push({ type: 'task_update', id: t.id, title: t.title, patch: { status: 'Done' }, before: { status: t.status } });
      } else lines.push(`• ${esc(t?.title || '')}: ${OBS[m.status]} ${T('(daily note only; Notion Status stays', '(catatan harian aja; Status Notion tetep')} ${t?.status || '?'})`);
    }
    opsList.push(saveOp(date, plan, after, T('Progress saved in the plan', 'Progress kesimpen di plan')));
    return ops.propose({ kind: 'plan', title: T('progress update', 'update progress'), text: lines.join('\n'), yes: T('Yes — save progress', 'Ya — simpen progress'), ops: opsList });
  }
  async function remove(n, date = now().date) {
    let plan;
    try { plan = await load(date); } catch (e) { return fail(e); }
    const it = plan?.items[n - 1];
    if (!it) return say(T(`No number ${n} on the checklist.`, `Nggak ada nomor ${n} di checklist.`));
    const after = nextRev({ ...plan, items: plan.items.filter((x) => x !== it), blocks: (plan.blocks || []).filter((b) => b.id !== it.id) }, 'remove', now().date);
    const block = (plan.blocks || []).find((b) => b.id === it.id && b.eventId);
    return ops.propose({ kind: 'plan', title: T('remove from plan', 'hapus dari plan'), text: [T(`Remove "${esc(it.title)}" from the ${pretty(date)} checklist?`, `Hapus "${esc(it.title)}" dari checklist ${pretty(date)}?`), T('The task stays in Notion.', 'Task-nya tetep di Notion.'), block ? T('Its calendar event stays too; delete it separately if you want.', 'Event kalendernya juga tetep; hapus terpisah kalau mau.') : ''].filter(Boolean).join('\n'), yes: T('Yes — remove from plan', 'Ya — keluarin dari plan'), ops: [saveOp(date, plan, after, T(`"${it.title}" removed from the plan`, `"${it.title}" dikeluarin dari plan`))] });
  }
  async function recap(date = now().date) {
    let plan; let byId;
    try { plan = await load(date); ({ byId } = await tasksById()); } catch (e) { return fail(e); }
    if (!plan?.items.length) return say(T(`No saved plan for ${pretty(date)}, so there is no recap. History before plans were saved is not known.`, `Nggak ada plan kesimpen buat ${pretty(date)}, jadi nggak ada recap.`));
    for (const it of plan.items) it.blocked = blockedInfo(byId.get(it.id) || {}, byId).blocked;
    const r = buildRecap(plan, byId, date, { T });
    const sec = (title, list) => (list.length ? [`<b>${title}</b>`, ...groupLines(list)] : []);
    const lines = [`<b>Recap · ${pretty(date)}</b>`, ...sec('✅ Done today', r.done), ...sec(T('✅ Done, completion date unknown', '✅ Done, tanggal kelarnya nggak diketahui'), r.doneUnknown), ...sec('🙂 In progress', r.progress), ...sec('😡 Delayed', r.delayed), ...sec(T('⛔ Blocked', '⛔ Keblok'), r.blocked), ...sec(T('Still planned', 'Masih di rencana'), r.planned)];
    lines.push('', T('Read-only: nothing was changed. "move unfinished to tomorrow" moves plan entries, never due dates.', 'Cuma baca: nggak ada yang diubah. "move unfinished to tomorrow" mindahin entry plan, bukan deadline.'));
    return say(lines.join('\n'));
  }
  const groupLines = (list) => { const by = new Map(); for (const x of list) { if (!by.has(x.group)) by.set(x.group, []); by.get(x.group).push(x.title); } return [...by].flatMap(([g, ts]) => [`${esc(g)}:`, ...ts.map((t) => `  • ${esc(t)}`)]); };

  return { open, choose, picked, proposeItems, carry, blocks, onWindows, onMinutes, onPlaceholder, onAllDay, toCalendar, progress, remove, recap, load, alertsFor };
}
