// Departure alerts (PRD v0.4 AG-03, AG-05). Travel time is the owner's number; the origin is what the owner says
// or, if not said, a located calendar event just before, shown with its source. No routing, no live location.
import { addDays, parts, pretty, toInstant, readDate } from './dates.js';
import { readCalendars } from './calendar.js';
import { candidates } from './relations.js';

export const LOOKBACK_MIN = 120;
export const CATCH_UP_MIN = 15;
export const BUFFER_SUGGESTION = 15;
const ONLINE = /(https?:\/\/|zoom|teams|meet\.google|google meet|online|webex|virtual|daring)/i;
export const physical = (loc) => !!(loc && loc.trim() && !ONLINE.test(loc));
export const alertKey = (eventId) => `alert:${eventId}`;
const inQuiet = (time, from, to) => (from > to ? time >= from || time < to : time >= from && time < to);

// A Dublin wall-clock time that does not exist (spring forward) or exists twice (fall back) is refused.
export function validLocal(date, time) {
  const i = toInstant(date, time);
  if (parts(i).time !== time) return false;
  const hourLater = parts(new Date(i.getTime() + 3600000));
  const hourEarlier = parts(new Date(i.getTime() - 3600000));
  return !(hourLater.date === date && hourLater.time === time) && !(hourEarlier.date === date && hourEarlier.time === time);
}
// Elapsed minutes back from the event start, across DST changes.
export function departure(date, start, minutes, buffer) {
  const i = new Date(toInstant(date, start).getTime() - (minutes + buffer) * 60000);
  const p = parts(i);
  return { date: p.date, time: p.time, at: i.getTime() };
}
// Planned origin from the calendar: one located event ending at most two hours before departure, with nothing
// in between. An event that spans the departure is a conflict, not an origin.
export function originFromCalendar(events, ev, dep) {
  const depMs = dep.at;
  const timed = events.filter((e) => !e.allDay && e.start && e.id !== ev.id && e.status !== 'cancelled');
  const span = timed.find((e) => toInstant(e.date, e.start).getTime() < depMs && toInstant(e.endDate || e.date, e.end || e.start).getTime() > depMs);
  if (span) return { conflict: span };
  const before = timed.filter((e) => toInstant(e.endDate || e.date, e.end || e.start).getTime() <= depMs)
    .sort((a, b) => toInstant(b.endDate || b.date, b.end).getTime() - toInstant(a.endDate || a.date, a.end).getTime());
  const prev = before[0];
  if (!prev) return {};
  const gap = (depMs - toInstant(prev.endDate || prev.date, prev.end).getTime()) / 60000;
  if (gap > LOOKBACK_MIN || !physical(prev.location)) return {};
  return { origin: prev.location, source: prev };
}
// "40", "40 menit dari rumah", "45 min from UCD, buffer 10"
export function readTrip(text) {
  const m = text.match(/(\d{1,3})\s*(?:m|min|mins|minutes?|menit)?\b/i);
  const buf = text.match(/(?:buffer|jeda|cadangan)\s*(\d{1,3})/i);
  const from = text.match(/\b(?:from|dari)\s+(.+?)(?:[,;]|\s+buffer|\s+jeda|$)/i);
  return { minutes: m ? Number(m[1]) : null, buffer: buf ? Number(buf[1]) : null, origin: from ? from[1].trim() : '' };
}

export function createTravel(ctx) {
  const { cfg, store, cal, say, btn, T, esc, now, fail, ops, clock, log = console } = ctx;
  const drafts = new Map(); // event id -> { ev, minutes, buffer, origin }

  const enabled = () => !!cfg.flags?.departures;
  const off = () => say(T('Departure alerts are switched off (PM_DEPARTURE_REMINDERS_ENABLED).', 'Alert berangkat lagi dimatiin (PM_DEPARTURE_REMINDERS_ENABLED).'));

  async function start(query) {
    if (!enabled()) return off();
    const n = now();
    const { events, failures } = await readCalendars(cal, cfg.google.readCalendars, n.date, addDays(n.date, 3));
    const timed = events.filter((e) => !e.allDay && e.start && toInstant(e.date, e.start).getTime() > clock().getTime());
    const c = candidates(query || '', timed);
    const hits = c.exact.length ? c.exact : c.partial.length ? c.partial : query ? [] : timed.filter((e) => physical(e.location)).slice(0, 5);
    if (failures.length && !hits.length) return say(T('I could not read every calendar, so I cannot find the event. Try again later.', 'Nggak semua kalender kebaca, jadi event-nya nggak ketemu. Coba lagi nanti.'));
    if (!hits.length) return say(T(`No upcoming event in the next 3 days matches "${esc(query)}".`, `Nggak ada event 3 hari ke depan yang cocok sama "${esc(query)}".`));
    if (hits.length > 1) return say(T('Which event?', 'Event yang mana?'), { buttons: hits.slice(0, 5).map((e) => btn(`${pretty(e.date, e.start)} ${e.title.slice(0, 30)}`, { type: 'tr_event', ev: e })) });
    return pick(hits[0]);
  }
  async function pick(ev) {
    if (!validLocal(ev.date, ev.start)) return say(T(`${ev.start} on ${pretty(ev.date)} is not a valid Dublin time (clock change). Fix the event time first.`, `${ev.start} di ${pretty(ev.date)} bukan jam Dublin yang valid (pergantian jam). Benerin jam event-nya dulu.`));
    if (ev.location && !physical(ev.location)) return say(T(`"${esc(ev.title)}" is online, so there is no commute to plan.`, `"${esc(ev.title)}" online, jadi nggak ada perjalanan.`));
    drafts.set(ev.id, { ev, minutes: null, buffer: null, origin: '' });
    if (!physical(ev.location)) return say(T(`Where is "${esc(ev.title)}"? The event has no location.`, `"${esc(ev.title)}" di mana? Event-nya nggak ada lokasinya.`), { forceReply: true, then: { type: 'tr_dest', id: ev.id } });
    return askMinutes(ev);
  }
  const askMinutes = (ev) => say(T(`How many minutes does the trip to ${esc(ev.location)} take, from where you will be? (e.g. "40" or "40 from home")`, `Perjalanan ke ${esc(ev.location)} butuh berapa menit dari tempat lo nanti? (contoh "40" atau "40 dari rumah")`), { forceReply: true, then: { type: 'tr_dur', id: ev.id } });
  async function onDest(p, text) {
    const d = drafts.get(p.id); if (!d) return say(T('That trip question expired. Ask again.', 'Pertanyaan perjalanan itu udah kadaluarsa. Minta lagi.'));
    if (!physical(text)) return say(T('That sounds online, so there is no commute.', 'Itu kedengerannya online, jadi nggak ada perjalanan.'));
    d.ev = { ...d.ev, location: text.trim() };
    return askMinutes(d.ev);
  }
  async function onDuration(p, text) {
    const d = drafts.get(p.id); if (!d) return say(T('That trip question expired. Ask again.', 'Pertanyaan perjalanan itu udah kadaluarsa. Minta lagi.'));
    const r = readTrip(text);
    if (!(r.minutes > 0)) return say(T('I need the trip time in minutes, e.g. "40".', 'Gue butuh lama perjalanan dalam menit, contoh "40".'), { forceReply: true, then: p });
    d.minutes = r.minutes; if (r.origin) d.origin = r.origin;
    if (r.buffer !== null) { d.buffer = r.buffer; return preview(d); }
    return say(T(`Arrive early? I suggest a ${BUFFER_SUGGESTION}-minute buffer; pick one.`, `Mau dateng lebih awal? Saran gue buffer ${BUFFER_SUGGESTION} menit; pilih.`), { buttons: [btn(T(`${BUFFER_SUGGESTION} min buffer`, `Buffer ${BUFFER_SUGGESTION} menit`), { type: 'tr_buf', id: d.ev.id, buffer: BUFFER_SUGGESTION }), btn(T('No buffer', 'Tanpa buffer'), { type: 'tr_buf', id: d.ev.id, buffer: 0 })] });
  }
  async function onBuffer(a) { const d = drafts.get(a.id); if (!d) return say(T('That trip question expired. Ask again.', 'Pertanyaan perjalanan itu udah kadaluarsa. Minta lagi.')); d.buffer = a.buffer; return preview(d); }
  async function onOrigin(p, text) { const d = drafts.get(p.id); if (!d) return; d.origin = text.trim(); d.originSource = 'owner'; return preview(d); }

  async function preview(d) {
    const { ev } = d;
    const dep = departure(ev.date, ev.start, d.minutes, d.buffer);
    if (dep.at <= clock().getTime()) return say(T(`Leaving at ${dep.time} would already be in the past, so there is nothing to remind.`, `Berangkat jam ${dep.time} udah lewat, jadi nggak ada yang perlu diingetin.`));
    let origin = d.origin; let source = d.origin ? T('you said so', 'kata lo') : '';
    const ownerOrigin = !!d.origin;
    if (!origin) {
      const { events, failures } = await readCalendars(cal, cfg.google.readCalendars, dep.date, addDays(dep.date, 1));
      const o = failures.length ? {} : originFromCalendar(events, ev, dep);
      if (o.conflict) return say(T(`To arrive on time you would leave at ${dep.time}, but "${esc(o.conflict.title)}" runs until ${o.conflict.end}. That does not work as planned: shorten one of them, or tell me a different trip time.`, `Biar tepat waktu lo harus berangkat ${dep.time}, tapi "${esc(o.conflict.title)}" baru kelar ${o.conflict.end}. Nggak bisa sesuai rencana: pendekin salah satunya, atau kasih waktu perjalanan lain.`));
      if (o.origin) { origin = o.origin; source = T(`calendar: "${o.source.title}" ends ${o.source.end}`, `kalender: "${o.source.title}" kelar ${o.source.end}`); }
      else return say(T(`At about ${dep.time}, where will you be leaving from?`, `Sekitar jam ${dep.time}, lo berangkat dari mana?`), { forceReply: true, then: { type: 'tr_origin', id: ev.id } });
    }
    const quiet = inQuiet(dep.time, cfg.times.quietFrom, cfg.times.quietTo);
    const lines = [`<b>${T('Departure alert', 'Alert berangkat')}</b>`,
      `• ${T('Event', 'Event')}: ${esc(ev.title)}, ${pretty(ev.date, ev.start)}`,
      `• ${T('To', 'Ke')}: ${esc(ev.location)}`,
      `• ${T('From', 'Dari')}: ${esc(origin)} (${esc(source)}${source.startsWith('cal') || source.startsWith('kal') ? T(' — a plan, not your live location', ' — rencana, bukan lokasi live') : ''})`,
      `• ${T('Trip', 'Perjalanan')}: ${d.minutes} min${d.buffer ? ` + ${d.buffer} min buffer` : T(', no buffer', ', tanpa buffer')}`,
      `• <b>${T('Leave at', 'Berangkat jam')} ${dep.time}</b> ${pretty(dep.date)}`];
    if (quiet) lines.push('', T(`⚠️ ${dep.time} is inside quiet hours (${cfg.times.quietFrom}–${cfg.times.quietTo}). The alert would be held until ${cfg.times.quietTo} and arrive late. Cancel if that is no use.`, `⚠️ ${dep.time} masuk jam tenang (${cfg.times.quietFrom}–${cfg.times.quietTo}). Alert-nya ditahan sampai ${cfg.times.quietTo} dan bakal telat. Batalin kalau nggak guna.`));
    lines.push('', T('This is an alert, not a calendar event.', 'Ini alert, bukan event kalender.'));
    const rec = { eventId: ev.id, calendarId: ev.calendarId, title: ev.title, date: ev.date, start: ev.start, location: ev.location, origin, originSource: source, originOwner: ownerOrigin, minutes: d.minutes, buffer: d.buffer, departDate: dep.date, departTime: dep.time, departAt: dep.at, status: 'approved', notified: {} };
    drafts.delete(ev.id);
    return ops.propose({ kind: 'alert', title: T(`departure alert for ${ev.title}`, `alert berangkat ${ev.title}`), text: lines.join('\n'), yes: T(`Yes — remind me at ${dep.time}`, `Ya — ingetin jam ${dep.time}`), ops: [{ type: 'state_put', key: alertKey(ev.id), value: rec, expires: addDays(ev.date, 2), title: T(`Departure alert saved for ${dep.time}`, `Alert berangkat kesimpen buat ${dep.time}`) }] });
  }

  // Scheduler: send each approved alert once, after checking the event is still the same.
  async function tick() {
    if (!enabled()) return;
    const n = parts(clock()); const nowMs = clock().getTime();
    const keys = await store.stateKeys('alert:').catch(() => []);
    for (const k of keys) {
      let a; try { a = JSON.parse((await store.getState(k)) || 'null'); } catch { a = null; }
      if (!a || a.status !== 'approved') continue;
      const due = nowMs >= a.departAt;
      const periodic = n.minute % 15 === 0;
      if (!due && !periodic) continue;
      const quietNow = inQuiet(n.time, cfg.times.quietFrom, cfg.times.quietTo);
      // Re-check the live event.
      let live; let failed = false;
      try { const r = await readCalendars(cal, cfg.google.readCalendars, a.date, addDays(a.date, 1)); failed = r.failures.some((f) => f.id === a.calendarId) || (r.failures.length && !r.events.some((e) => e.id === a.eventId)); live = r.events.find((e) => e.id === a.eventId); }
      catch (e) { failed = true; log.error?.(e); }
      if (failed) {
        if (due && !a.notified.fail && !quietNow) { a.notified.fail = true; await put(k, a); await say(T(`I could not check "${esc(a.title)}" in the calendar, so I am not sending a departure instruction that may be wrong. Planned departure was ${a.departTime}.`, `Gue nggak bisa ngecek "${esc(a.title)}" di kalender, jadi gue nggak kirim instruksi berangkat yang mungkin salah. Rencana berangkat jam ${a.departTime}.`)); }
        continue;
      }
      if (!live) { a.status = 'cancelled'; await put(k, a); continue; }
      if (live.start !== a.start || live.date !== a.date || (live.location || '') !== (a.location || '')) {
        a.status = 'stale'; await put(k, a);
        if (quietNow) { a.status = 'stale-pending'; await put(k, a); continue; }
        await notifyChange(a, live);
        continue;
      }
      if (!due) continue;
      const late = Math.round((nowMs - a.departAt) / 60000);
      const heldByQuiet = inQuiet(a.departTime, cfg.times.quietFrom, cfg.times.quietTo);
      if (quietNow) continue;
      if (late > CATCH_UP_MIN && !heldByQuiet) { a.status = 'missed'; await put(k, a); continue; }
      if (toInstant(a.date, a.start).getTime() <= nowMs) { a.status = 'missed'; await put(k, a); continue; }
      a.status = 'sent'; a.sentAt = nowMs; await put(k, a); // recorded first: a crash loses one alert instead of sending two
      await say(`🚶 ${T(`Leave now for <b>${esc(a.title)}</b> (${a.start}, ${esc(a.location)}) from ${esc(a.origin)}.`, `Berangkat sekarang ke <b>${esc(a.title)}</b> (${a.start}, ${esc(a.location)}) dari ${esc(a.origin)}.`)}${late > 0 ? T(` This is ${late} minute${late === 1 ? '' : 's'} late.`, ` Ini telat ${late} menit.`) : ''}`);
    }
    // Changes noticed during quiet hours are reported once when they end.
    if (!inQuiet(n.time, cfg.times.quietFrom, cfg.times.quietTo)) for (const k of keys) {
      let a; try { a = JSON.parse((await store.getState(k)) || 'null'); } catch { a = null; }
      if (a?.status !== 'stale-pending') continue;
      const r = await readCalendars(cal, cfg.google.readCalendars, a.date, addDays(a.date, 1)).catch(() => null);
      const live = r?.events.find((e) => e.id === a.eventId);
      a.status = live ? 'stale' : 'cancelled'; await put(k, a);
      if (live) await notifyChange(a, live);
    }
  }
  const put = (k, a) => store.setState(k, JSON.stringify(a), { expires: addDays(a.date, 2) });
  async function notifyChange(a, live) {
    if (a.notified.change === `${live.date} ${live.start} ${live.location || ''}`) return;
    a.notified.change = `${live.date} ${live.start} ${live.location || ''}`;
    await put(alertKey(a.eventId), a);
    if ((live.location || '') !== (a.location || '')) {
      drafts.set(live.id, { ev: live, minutes: null, buffer: null, origin: '' });
      await say(T(`"${esc(a.title)}" changed place to ${esc(live.location || 'no location')}. The old ${a.departTime} alert is off. How long is the new trip?`, `"${esc(a.title)}" pindah tempat ke ${esc(live.location || 'tanpa lokasi')}. Alert ${a.departTime} yang lama mati. Perjalanan barunya berapa lama?`), { forceReply: true, then: { type: 'tr_dur', id: live.id } });
      return;
    }
    await say(T(`"${esc(a.title)}" moved to ${pretty(live.date, live.start)}. The old ${a.departTime} alert is off.`, `"${esc(a.title)}" pindah ke ${pretty(live.date, live.start)}. Alert ${a.departTime} yang lama mati.`));
    drafts.set(live.id, { ev: live, minutes: a.minutes, buffer: a.buffer, origin: a.originOwner ? a.origin : '' });
    return preview(drafts.get(live.id));
  }

  return { start, pick, onDest, onDuration, onBuffer, onOrigin, tick, enabled };
}
export { readDate };
