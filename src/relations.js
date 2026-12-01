// Task relationships (PRD v0.4 AG-11) and the deterministic record lookup of AG-01.
// Prerequisites are stored once, as "Blocked by" on the dependent task. Related tasks are stored on one side and
// shown on both. External blockers are the owner's own words in "Waiting on". The model never decides a link.

const CONT = new Set(['lanjut', 'lanjutin', 'continue', 'continuing', 'keep', 'terusin', 'nerusin', 'progress', 'update', 'ngerjain', 'kerjain', 'working', 'work', 'on', 'the', 'a', 'an', 'to', 'of', 'and', 'for', 'my', 'in', 'with', 'yang', 'dan', 'di', 'ke', 'buat', 'itu', 'ini', 'udah', 'mau', 'gw', 'gue', 'aku', 'saya', 'lagi', 'task']);
// Lowercase, punctuation out; company names, numbers and course codes stay.
export const normTitle = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const tokens = (s) => normTitle(s).split(' ').filter((w) => w && !CONT.has(w));

// Existing records a few words point at: unique full title first, then records whose meaningful words all appear.
// At most five, in stable title order. A partial match is never written to without a choice.
export function candidates(query, items, key = (i) => i.title) {
  const q = normTitle(query);
  if (!q) return { exact: [], partial: [] };
  const exact = items.filter((i) => normTitle(key(i)) === q || (tokens(key(i)).join(' ') && tokens(key(i)).join(' ') === tokens(query).join(' ')));
  if (exact.length) return { exact: exact.slice(0, 5), partial: [] };
  const qt = new Set(tokens(query));
  const partial = items.filter((i) => {
    const it = tokens(key(i));
    if (!it.length || !qt.size) return false;
    const recInQuery = it.every((w) => qt.has(w));
    const queryInRec = qt.size >= 2 && [...qt].every((w) => it.includes(w));
    return recInQuery || queryInRec;
  }).sort((a, b) => key(a).localeCompare(key(b)) || String(a.id).localeCompare(String(b.id)));
  return { exact: [], partial: partial.slice(0, 5), more: partial.length > 5 };
}

// Blocked state, derived each time. byId holds every task, Done ones included.
export function blockedInfo(task, byId) {
  const reasons = [];
  for (const id of task.blockedBy || []) {
    const pre = byId.get(id);
    if (!pre) reasons.push({ kind: 'missing', id, text: 'a prerequisite that no longer exists' });
    else if (pre.status !== 'Done') reasons.push({ kind: 'task', id, text: `"${pre.title}"` });
  }
  if ((task.waitingOn || '').trim()) reasons.push({ kind: 'external', text: task.waitingOn.trim() });
  return { blocked: reasons.length > 0, reasons, label: reasons.map((r) => r.text).join('; ') };
}
// Would "a is blocked by b" close a loop? True when a is already a prerequisite somewhere above b.
export function wouldCycle(aId, bId, byId) {
  if (aId === bId) return true;
  const seen = new Set(); const stack = [bId];
  while (stack.length) {
    const id = stack.pop();
    if (id === aId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of byId.get(id)?.blockedBy || []) stack.push(next);
  }
  return false;
}
// Related tasks shown both ways from a one-sided link.
export const relatedOf = (task, all) => [...new Set([...(task.related || []), ...all.filter((t) => (t.related || []).includes(task.id)).map((t) => t.id)])];

// Plain sentences about how work connects. Rules only, so they work with the model down.
export function readRelation(text) {
  const t = text.trim().replace(/[.!]+$/, '');
  let m;
  if ((m = t.match(/^(.+?)\s+(?:itu\s+|is\s+(?:a\s+)?)?(?:prerequisite|prereq|syarat)\s+(?:buat|for|untuk|sebelum|of)\s+(.+)$/i))) return { type: 'prereq', pre: m[1], dep: m[2] };
  if ((m = t.match(/^(.+?)\s+(?:is\s+|itu\s+)?(?:blocked by|keblok(?:ir)? sama|nunggu kelar)\s+(.+)$/i))) return { type: 'prereq', pre: m[2], dep: m[1] };
  if ((m = t.match(/^next steps?\s+(?:setelah|after|dari|from)\s+(.+?)\s*[:,]\s*(.+)$/i))) return { type: 'next', after: m[1], next: m[2] };
  if ((m = t.match(/^(.+?)\s*(?:->|→|:|,)?\s*(?:lagi\s+)?(?:nunggu|nungguin|menunggu|waiting (?:for|on)|blocked on)\s+(.+)$/i))) return { type: 'waiting', task: m[1], on: m[2] };
  return null;
}
// "nunggu cleaned dataset dari Alex; blok analysis task" -> { on, blocks }
export function readWaitingAnswer(text) {
  const m = text.match(/^(.*?)(?:[;,]|\s+-\s+)\s*(?:blok(?:ir)?|blocks?|ngeblok|nahan|buat|for)\s+(.+)$/i);
  const on = (m ? m[1] : text).replace(/^\s*(?:nunggu|nungguin|menunggu|waiting (?:for|on))\s+/i, '').trim();
  return { on, blocks: m ? m[2].trim() : '' };
}
