// Confirmations that mean exactly what they show (PRD v0.4 AG-06).
// A write proposal is an immutable preview: target records, old and new values, side effects. It is kept in
// Agent State, so a restart restores it (never executes it), and its buttons carry the proposal id and
// revision, so a superseded, expired or repeated tap writes nothing. Before executing, every target is read
// again; if it changed since the preview, a refreshed preview is shown instead of overwriting.
import { addDays } from './dates.js';

export const EXPIRY_MS = 10 * 60 * 1000;
const KEY = 'pm:pending';
const RECEIPTS = 'pm:receipts';
const RECEIPT_DAYS = 30;
// Text that sounds like consent but is not a tap.
export const ACK = /^\s*(y|ya+|yes+|yep|yup|ok(e|ay)?|sip|siap|gas|confirm(ed)?|lanjut|setuju|boleh|iya+|yoi|bener|betul)[\s!.]*$/i;

export function createOps({ store, say, T, esc, clock, log = console, executors, isoDay }) {
  let cache; // undefined: not loaded, null: none
  const nowMs = () => clock().getTime();
  const newId = () => `${nowMs().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  async function load() {
    if (cache !== undefined) return cache;
    const raw = await store.getState(KEY);
    try { cache = raw ? JSON.parse(raw) : null; } catch { cache = null; }
    return cache;
  }
  async function save(p) {
    await store.setState(KEY, p ? JSON.stringify(p) : '', { expires: p ? new Date(p.expires).toISOString() : null });
    cache = p;
  }
  async function active() {
    const p = await load().catch(() => null);
    return p && p.expires > nowMs() ? p : null;
  }
  async function receipts() {
    try { return JSON.parse((await store.getState(RECEIPTS)) || '{}'); } catch { return {}; }
  }
  async function addReceipt(pid, outcome) {
    const all = await receipts();
    const cutoff = nowMs() - RECEIPT_DAYS * 86400000;
    for (const [k, v] of Object.entries(all)) if (v.at < cutoff) delete all[k];
    all[pid] = { at: nowMs(), outcome };
    await store.setState(RECEIPTS, JSON.stringify(all), { expires: addDays(isoDay(), RECEIPT_DAYS) });
  }

  // Buttons: Yes (the label says what it does), optional choices that only change the proposal, Cancel.
  function buttons(p) {
    const b = [{ text: p.yes, data: `pm:y:${p.pid}:${p.rev}` }];
    (p.choices || []).forEach((c, i) => b.push({ text: c.label, data: `pm:c:${p.pid}:${p.rev}:${i}` }));
    b.push({ text: T('Cancel', 'Batal'), data: `pm:n:${p.pid}:${p.rev}` });
    return b;
  }
  async function show(p, prefix = '') {
    const msg = await say(`${prefix}${p.text}`, { rawButtons: buttons(p) });
    return msg;
  }

  // Shows a write proposal. Returns false (and says why) when it cannot be kept safely.
  // spec: { kind, text, yes, ops, choices?, meta? }. A different active proposal is replaced, with a notice.
  async function propose(spec, { revise } = {}) {
    const prev = await active();
    const p = {
      pid: revise ? revise.pid : newId(), rev: revise ? revise.rev + 1 : 1,
      kind: spec.kind, title: spec.title || '', text: spec.text, yes: spec.yes, ops: spec.ops, choices: spec.choices || [], meta: spec.meta || {},
      created: nowMs(), expires: nowMs() + EXPIRY_MS,
    };
    try { await save(p); }
    catch (e) {
      log.error?.(e);
      await say(T('I could not save this confirmation in Agent State, so I am not showing buttons that would look like they work. Nothing was changed. Try again in a minute.', 'Gue gagal nyimpen konfirmasi ini di Agent State, jadi gue nggak kasih tombol yang keliatannya jalan padahal nggak. Nggak ada yang berubah. Coba lagi semenit lagi.'));
      return false;
    }
    const note = prev && prev.pid !== p.pid ? T(`(The earlier proposal "${esc(prev.title || prev.kind)}" was replaced; its buttons no longer work.)\n\n`, `(Usulan sebelumnya "${esc(prev.title || prev.kind)}" udah diganti; tombolnya nggak berlaku lagi.)\n\n`) : '';
    await show(p, note);
    return p;
  }
  // A new write request elsewhere replaces the pending proposal (F20).
  async function supersede(reason = '') {
    const p = await active();
    if (!p) return;
    await save(null).catch(() => {});
    await say(T(`The earlier proposal "${esc(p.title || p.kind)}" was replaced${reason ? ` by ${reason}` : ''}; its buttons no longer work.`, `Usulan sebelumnya "${esc(p.title || p.kind)}" udah diganti${reason ? ` sama ${reason}` : ''}; tombolnya nggak berlaku lagi.`));
  }
  async function reshow(prefix = '') { const p = await active(); if (p) await show(p, prefix); return p; }

  async function onCallback(data) {
    const [, kind, pid, rev, choice] = data.split(':');
    const done = (await receipts())[pid];
    if (done && kind === 'y') return say(T('Already processed. Nothing was written twice.', 'Udah diproses. Nggak ada yang ketulis dua kali.'));
    const p = await load().catch(() => null);
    if (!p || p.pid !== pid) return say(T('This confirmation is no longer active. Nothing changed.', 'Konfirmasi ini udah nggak aktif. Nggak ada yang berubah.'));
    if (p.expires <= nowMs()) { await save(null).catch(() => {}); return say(T('This confirmation expired after 10 minutes. Nothing changed: ask again to see the current record.', 'Konfirmasi ini udah kadaluarsa (10 menit). Nggak ada yang berubah: minta lagi biar liat data terbaru.')); }
    if (String(p.rev) !== rev) return say(T('That was an older version of this preview. Use the latest one.', 'Itu versi lama dari preview ini. Pake yang paling baru.'));
    if (kind === 'n') { await save(null); return say(T('Cancelled. Nothing changed.', 'Batal. Nggak ada yang berubah.')); }
    if (kind === 'c') {
      const c = p.choices[Number(choice)];
      const ex = executors.choose?.[p.kind];
      if (!c || !ex) return say(T('That option is gone.', 'Opsi itu udah nggak ada.'));
      const spec = await ex(p, c);
      return spec ? propose(spec, { revise: p }) : undefined;
    }
    return execute(p);
  }

  async function execute(p) {
    // Freshness: every target is read again and compared with the preview.
    const stale = [];
    for (const op of p.ops) {
      const ex = executors[op.type];
      if (!ex) continue;
      if (ex.check) {
        const r = await ex.check(op).catch((e) => ({ error: e }));
        if (r?.error) { await save(null).catch(() => {}); return say(T(`Could not re-read "${esc(op.title || '')}" before writing, so nothing was changed: ${esc(r.error.message)}. Try again.`, `Gagal baca ulang "${esc(op.title || '')}" sebelum nulis, jadi nggak ada yang berubah: ${esc(r.error.message)}. Coba lagi.`)); }
        if (r?.stale) stale.push({ op, r });
      }
    }
    if (stale.length) {
      const refresh = executors.refresh?.[p.kind];
      const spec = refresh ? await refresh(p, stale) : null;
      if (spec) return propose(spec, { revise: p });
      await save(null).catch(() => {});
      return say(T('The record changed since this preview, so nothing was written. Ask again to see the current values.', 'Datanya udah berubah sejak preview ini, jadi nggak ada yang ditulis. Minta lagi biar liat nilai terbaru.'));
    }
    // Consume first: a second tap during a slow write finds nothing to run.
    await save(null);
    const refs = {}; const ok = []; let failed = null; let uncertain = null;
    const ops = p.ops;
    let i = 0;
    for (; i < ops.length; i++) {
      const op = ops[i];
      try {
        const r = await executors[op.type].run(op, refs);
        if (r?.uncertain) { uncertain = { op, r }; i += 1; break; }
        ok.push({ op, text: r?.text || op.title || op.type });
      } catch (e) { log.error?.(e); failed = { op, error: e }; i += 1; break; }
    }
    const rest = ops.slice(i);
    await addReceipt(p.pid, failed ? 'partial' : uncertain ? 'uncertain' : 'ok').catch((e) => log.error?.(e));
    const lines = [];
    if (ok.length) lines.push(ok.length === ops.length ? T('Done:', 'Beres:') : T(`Done (${ok.length} of ${ops.length}):`, `Beres (${ok.length} dari ${ops.length}):`), ...ok.map((x) => `✓ ${x.text}`));
    if (failed) lines.push('', T(`Failed: ${esc(failed.op.title || failed.op.type)} (${esc(failed.error.message)}). Nothing after it was attempted.`, `Gagal: ${esc(failed.op.title || failed.op.type)} (${esc(failed.error.message)}). Yang sesudahnya nggak dicoba.`));
    if (uncertain) lines.push('', uncertain.r.text);
    if (rest.length && (failed || uncertain)) lines.push(T('Not attempted:', 'Belum dicoba:'), ...rest.map((x) => `• ${esc(x.title || x.type)}`), T('Send the request again for those; I will show a fresh preview.', 'Kirim lagi request-nya buat yang itu; nanti gue kasih preview baru.'));
    const after = executors.after?.[p.kind];
    await say(lines.join('\n') || T('Nothing to do.', 'Nggak ada yang perlu dikerjain.'), after ? await after(p, refs, { ok, failed, uncertain }) : {});
    return { ok, failed, uncertain, refs };
  }

  return { propose, supersede, active, reshow, onCallback, buttons, clearCache: () => { cache = undefined; } };
}
