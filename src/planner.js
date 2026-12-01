// Daily checklist and optional time blocks (PRD v0.4 AG-12), daily recap (AG-07).
// Pure helpers first; the conversation flows are in createPlanner. Nothing here assumes a workday, a duration
// or a deadline: unknown stays unknown, and every saved change goes through a Yes.
import { addDays, pretty } from './dates.js';

export const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
export const toHHMM = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
export const planKey = (date) => `plan:${date}`;
export const PLACEHOLDER = 30;
export const ROWS_PER_MESSAGE = 10;

// Timed, non-cancelled events on a date as merged [start, end) minute intervals. All-day events are separate.
export function busy(events, date, { allDayBlocks = [] } = {}) {
  const iv = [];
  for (const e of events) {
    if (e.status === 'cancelled' || e.declined) continue;
    if (e.allDay) { if (allDayBlocks.includes(e.id || e.title) && e.date <= date && (e.endDate || addDays(e.date, 1)) > date) iv.push([0, 24 * 60]); continue; }
    if (e.date !== date || !e.start) continue;
    const end = e.endDate && e.endDate > date ? 24 * 60 : toMin(e.end || e.start);
    iv.push([toMin(e.start), Math.max(toMin(e.start), end)]);
  }
  return union(iv);
}
export function union(iv) {
  const s = [...iv].sort((a, b) => a[0] - b[0]); const out = [];
  for (const x of s) { const last = out[out.length - 1]; if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]); else out.push([...x]); }
  return out;
}
export const bookedMinutes = (events, date) => busy(events, date).reduce((t, [a, b]) => t + b - a, 0);
// Overlapping timed events, for the conflict view.
export function conflicts(events, date) {
  const timed = events.filter((e) => !e.allDay && e.date === date && e.start).sort((a, b) => a.start.localeCompare(b.start));
  const out = [];
  for (let i = 0; i < timed.length; i++) for (let j = i + 1; j < timed.length; j++) if (timed[j].start < (timed[i].end || timed[i].start)) out.push([timed[i], timed[j]]);
  return out;
}
function subtract(free, take) {
  const out = [];
  for (const [a, b] of free) {
    let segs = [[a, b]];
    for (const [c, d] of take) segs = segs.flatMap(([x, y]) => (d <= x || c >= y ? [[x, y]] : [[x, Math.max(x, c)], [Math.min(y, d), y]].filter(([p, q]) => q > p)));
    out.push(...segs);
  }
  return out;
}
// Whole tasks, in the accepted order, into the earliest free interval that fits. Never split, never overlap.
// items: [{ id, minutes|null, blocked }]. Returns blocks, unallocated, unknown (no duration) and blocked ids.
export function allocate(items, { windows, breaks = [], busy: taken = [] }) {
  let free = subtract(windows.map((w) => [toMin(w.start), toMin(w.end)]).filter(([a, b]) => b > a), [...taken, ...breaks.map((w) => [toMin(w.start), toMin(w.end)])]);
  const blocks = []; const unallocated = []; const unknown = []; const blocked = [];
  for (const it of items) {
    if (it.blocked) { blocked.push(it.id); continue; }
    if (!(it.minutes > 0)) { unknown.push(it.id); continue; }
    const slot = free.sort((a, b) => a[0] - b[0]).find(([a, b]) => b - a >= it.minutes);
    if (!slot) { unallocated.push(it.id); continue; }
    blocks.push({ id: it.id, start: toHHMM(slot[0]), end: toHHMM(slot[0] + it.minutes) });
    free = subtract(free, [[slot[0], slot[0] + it.minutes]]);
  }
  return { blocks, unallocated, unknown, blocked };
}

// "13:00-17:00, break 15:00-15:30", "9-12 dan 14-18", "jam 13 sampai 15"
export function readWindows(text) {
  const windows = []; const breaks = [];
  const re = /(break|istirahat|ishoma|rehat)?\s*(?:jam\s*)?(\d{1,2})(?:[:.](\d{2}))?\s*(?:-|–|—|to|sampai|sampe|s\/d)\s*(\d{1,2})(?:[:.](\d{2}))?/gi;
  for (const m of text.matchAll(re)) {
    const a = `${m[2].padStart(2, '0')}:${m[3] || '00'}`; const b = `${m[4].padStart(2, '0')}:${m[5] || '00'}`;
    if (toMin(a) >= toMin(b) || toMin(b) > 24 * 60) continue;
    (m[1] ? breaks : windows).push({ start: a, end: b });
  }
  return { windows, breaks };
}
// "1 60, 2 30m, 3 1h, 4 1.5h" -> { 1: 60, 2: 30, 3: 60, 4: 90 } keyed by row number.
export function readDurations(text) {
  const out = {};
  for (const m of text.matchAll(/(\d+)\s*[:=]?\s*(\d+(?:[.,]\d+)?)\s*(h|hr|hrs|hours?|jam|m|min|mins|minutes?|menit)?\b/gi)) {
    const n = Number(m[2].replace(',', '.')); const unit = (m[3] || 'm').toLowerCase();
    const minutes = Math.round(/^(h|hr|hrs|hour|hours|jam)$/.test(unit) ? n * 60 : n);
    if (minutes > 0 && Number.isInteger(minutes)) out[Number(m[1])] = minutes;
  }
  return out;
}
// Numbers in "1,3,5", "1-3 dan 7"
export function readNumbers(text) {
  const out = [];
  for (const m of text.matchAll(/(\d+)\s*(?:-|–)\s*(\d+)|(\d+)/g)) {
    if (m[3]) out.push(Number(m[3]));
    else for (let k = Number(m[1]); k <= Number(m[2]) && k < Number(m[1]) + 30; k++) out.push(k);
  }
  return [...new Set(out)];
}
// Progress in a current plan: "done 2, 4", "2 ✅", "task 2 🙂, task 4 😡". Returns [{ n, status }] or null.
export function readProgress(text) {
  const t = text.trim();
  let m;
  if ((m = t.match(/^(?:done|selesai|kelar|beres|udah kelar)\s+(?:no\.?\s*|nomor\s*|task\s*)?([\d,\s&dan-]+)$/i))) return readNumbers(m[1]).map((n) => ({ n, status: 'done' }));
  const out = [];
  for (const x of t.matchAll(/(?:task|no\.?|nomor|#)?\s*(\d+)\s*(✅|🙂|😡|done|in progress|progress|delayed|telat)/gi)) {
    const s = x[2].toLowerCase();
    out.push({ n: Number(x[1]), status: s === '✅' || s === 'done' ? 'done' : s === '😡' || s === 'delayed' || s === 'telat' ? 'delayed' : 'progress' });
  }
  return out.length ? out : null;
}
export const OBS = { done: '✅ Done', progress: '🙂 In progress', delayed: '😡 Delayed' };

// The plan as stored in Agent State.
export const emptyPlan = (date) => ({ date, rev: 0, items: [], windows: [], breaks: [], minutes: {}, placeholders: [], allDayBlocks: [], allDayAsked: [], blocks: [], obs: [], history: [] });
export const parsePlanJSON = (raw, date) => { try { const p = JSON.parse(raw || ''); return p && p.date ? { ...emptyPlan(date), ...p } : null; } catch { return null; } };
export const nextRev = (plan, change, at) => ({ ...plan, rev: (plan.rev || 0) + 1, history: [...(plan.history || []), { rev: (plan.rev || 0) + 1, at, change }].slice(-30) });

// Numbered checklist lines, split ten to a message. Nothing is cut.
export function checklistMessages(plan, byId, { blockedOf, T, esc }) {
  const rows = plan.items.map((it, i) => {
    const t = byId.get(it.id);
    const status = !t ? T('missing in Notion', 'nggak ada di Notion') : t.status;
    const bits = [status];
    if (t?.due) bits.push(`due ${pretty(t.due, t.time)}`);
    const mins = plan.minutes[it.id];
    if (mins) bits.push(`${mins}m${(plan.placeholders || []).includes(it.id) ? T(' (placeholder)', ' (placeholder)') : ''}`);
    const b = t && blockedOf(t);
    if (b?.blocked) bits.push(`⛔ ${b.label}`);
    const obs = [...(plan.obs || [])].reverse().find((o) => o.id === it.id && o.date === plan.date);
    if (obs) bits.push(OBS[obs.status]);
    const block = (plan.blocks || []).find((x) => x.id === it.id);
    return `${i + 1}. ${block ? `${block.start}–${block.end} ` : ''}${esc(t?.title || it.title)}${it.group ? ` [${esc(it.group)}]` : ''}\n    ${bits.join(' · ')}`;
  });
  const out = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_MESSAGE) out.push(rows.slice(i, i + ROWS_PER_MESSAGE).join('\n'));
  return out;
}

// Recap: what the record shows, never more. "Done today" needs a completion observed today.
export function recap(plan, byId, today, { T }) {
  const done = []; const progress = []; const delayed = []; const blocked = []; const planned = []; const doneUnknown = [];
  for (const it of plan.items) {
    const t = byId.get(it.id);
    const title = t?.title || it.title;
    const obs = [...(plan.obs || [])].reverse().find((o) => o.id === it.id);
    const group = it.group || t?.area || T('Other', 'Lainnya');
    const line = { group, title };
    if (obs?.status === 'done' && obs.date === today) done.push(line);
    else if (t?.status === 'Done') doneUnknown.push(line);
    else if (obs?.status === 'delayed') delayed.push(line);
    else if (obs?.status === 'progress' || t?.status === 'In progress') progress.push(line);
    else if (it.blocked) blocked.push(line);
    else planned.push(line);
  }
  return { done, doneUnknown, progress, delayed, blocked, planned };
}
