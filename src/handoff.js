// Suggested next steps and copyable handoff prompts (PRD v0.4 AG-14).
// Facts in a handoff come from the task record only; anything missing says "Not provided". The model may add
// a clearly labelled suggestion section, nothing else. Nothing is sent anywhere: the prompt is shown to copy.
import { pretty } from './dates.js';
import { ownerContext } from './persona.js';

export function handoffTemplate(t, { tool = 'Claude', T }) {
  const nil = T('Not provided', 'Belum ada');
  const lines = [
    `${T(`Prompt for ${tool}`, `Prompt buat ${tool}`)}:`,
    '',
    `Objective: help me with "${t.title}".`,
    `Task context: ${t.details?.trim() || nil}`,
    `Brief: ${t.brief?.trim() || nil}`,
    `Deadline: ${t.due ? pretty(t.due, t.time) : nil}`,
    `Area: ${t.area || nil}`,
    t.waitingOn ? `Waiting on: ${t.waitingOn}` : null,
    '',
    'Requested output: a short plan of the work, the first concrete step, and the questions I should answer before starting.',
    '',
    'Missing information (ask me before assuming):',
    ...[!t.details?.trim() && '- what the task is for', !t.brief?.trim() && '- the brief or assignment text', !t.due && '- the deadline'].filter(Boolean),
    t.brief?.trim() ? '- attach the brief file itself; you cannot see files Komplot has seen' : null,
    'Do not invent requirements, dates or people.',
  ].filter((x) => x !== null);
  return lines.join('\n');
}

export function createHandoff(ctx) {
  const { cfg, store, llm, say, btn, T, esc, fail, ops } = ctx;

  async function handoff(task, { tool = 'Claude' } = {}) {
    let text = handoffTemplate(task, { tool, T });
    let note = '';
    if (llm.enabled) {
      try {
        const extra = await llm.generate([{ text: `${ownerContext(cfg)}Task: ${task.title}\nWhat it is for: ${task.details || 'not provided'}\nDeadline: ${task.due ? pretty(task.due) : 'not provided'}\nWrite 2 to 3 short lines a person could add to a prompt for an AI assistant, saying what kind of help to ask for. Do not state requirements, facts, dates or people that are not given above. Plain text, no preamble.` }], { system: 'You draft short, factual prompt text. Output only the lines.' });
        if (extra) text += `\n\n${T('Suggested request (draft):', 'Saran permintaan (draft):')}\n${String(extra).trim()}`;
      } catch { note = T('The model did not answer, so this is the plain template from the record.', 'Model-nya nggak jawab, jadi ini template polos dari data task.'); }
    } else note = T('No model is set up, so this is the plain template from the record.', 'Belum ada model, jadi ini template polos dari data task.');
    return say(`<pre>${esc(text)}</pre>${note ? `\n${note}` : ''}\n${T('Copy it. Nothing was sent anywhere.', 'Copy aja. Nggak ada yang dikirim ke mana-mana.')}`, { buttons: [btn(T('Save to the task Details', 'Simpen ke Details task'), { type: 'ho_save', id: task.id, text })] });
  }
  async function saveToTask(a) {
    let t; try { t = await store.getTask(a.id); } catch (e) { return fail(e); }
    if (!t) return say(T('That task is gone.', 'Task-nya udah nggak ada.'));
    const appended = [t.details, `--- Handoff prompt ---\n${a.text}`].filter((x) => x && x.trim()).join('\n\n').slice(0, 1900);
    return ops.propose({ kind: 'task', title: T('save handoff', 'simpen handoff'), text: [T(`Append the handoff prompt to the Details of "${esc(t.title)}"?`, `Tambahin prompt handoff ke Details "${esc(t.title)}"?`), T('Existing text stays; the prompt is added below it.', 'Teks yang ada tetep; prompt-nya ditambah di bawah.')].join('\n'), yes: T('Yes — append', 'Ya — tambahin'), ops: [{ type: 'task_update', id: t.id, title: t.title, patch: { details: appended }, before: { details: t.details || '' } }] });
  }
  // Up to three suggestions; each becomes a task only on its own Create tap.
  async function nextSteps(task) {
    if (!llm.enabled) return say(T('Without the model I cannot draft tailored next steps. Options:', 'Tanpa model gue nggak bisa bikin saran yang pas. Pilihan:'), { buttons: [btn(T('Draft handoff prompt', 'Bikin prompt handoff'), { type: 'ho_draft', id: task.id }), btn(T('Add a prerequisite', 'Tambah prasyarat'), { type: 'rel_menu', id: task.id, title: task.title, text: '' })] });
    let out;
    try { out = await llm.generate([{ text: `${ownerContext(cfg)}Task: ${task.title}\nWhat it is for: ${task.details || 'not provided'}\nDeadline: ${task.due ? pretty(task.due) : 'not provided'}\nPropose up to three next steps. JSON only: {"steps":[{"title": short imperative, "kind": "prerequisite" | "do" | "find out"}], "question": one question if the context is too thin, else ""}. Never claim someone agreed, an offer exists or work is complete.` }], { json: true, system: 'You extract structured data. Output JSON only.' }); }
    catch (e) { return say(T(`No suggestions right now (${esc(e.message)}).`, `Belum bisa kasih saran (${esc(e.message)}).`), { buttons: [btn(T('Draft handoff prompt', 'Bikin prompt handoff'), { type: 'ho_draft', id: task.id })] }); }
    const steps = (out?.steps || []).filter((s) => s && s.title).slice(0, 3);
    if (!steps.length) return say(out?.question ? esc(out.question) : T('Not enough context for useful steps. What is the task for?', 'Konteksnya kurang buat saran. Task ini buat apa?'));
    const label = { prerequisite: T('prerequisite', 'prasyarat'), do: T('do', 'kerjain'), 'find out': T('find out', 'cari tau') };
    return say([`<b>${T('Suggestions', 'Saran')} · ${esc(task.title)}</b>`, ...steps.map((s, i) => `${i + 1}. ${esc(s.title)} (${label[s.kind] || s.kind})`), '', T('Nothing is created until you tap one.', 'Belum ada yang dibikin sampai lo tap salah satunya.')].join('\n'), { buttons: [...steps.map((s) => btn(T(`Create: ${s.title}`, `Bikin: ${s.title}`).slice(0, 60), { type: 'make_task_plain', title: s.title.slice(0, 120) })), btn(T('Draft handoff prompt', 'Bikin prompt handoff'), { type: 'ho_draft', id: task.id })] });
  }
  return { handoff, saveToTask, nextSteps };
}
