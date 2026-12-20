/* Novella Choice 2 — pure narrative engine, independent of SillyTavern UI. */
export const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
export const key = s => clean(s).toLowerCase();
export function tag(source, name) {
    const m = new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + name + '\\s*>', 'i').exec(String(source ?? ''));
    return m ? m[1].trim() : '';
}
export function attr(source, name) {
    const re = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|«([^»]*)»|([^\\s>]+))', 'i');
    const m = re.exec(source || '');
    return m ? clean(m[1] ?? m[2] ?? m[3] ?? m[4]) : '';
}
function plain(s) { return clean(String(s || '').replace(/<[^>]*>/g, ' ')); }
function parseStage(id, body) {
    const stage = {
        id: clean(id), name: clean(tag(body, 'name')) || clean(id), steps: [],
        choice: null, next: clean(tag(body, 'next')), ending: /<end\s*\/?\s*>/i.test(body),
        endingText: tag(body, 'outcome') || tag(body, 'ending') || tag(body, 'summary') || '',
    };
    const source = tag(body, 'beats') || tag(body, 'steps') || body;
    const re = /<(beat|step)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
    let m;
    while ((m = re.exec(source))) {
        const payload = m[3];
        const fallback = tag(payload, 'internal') || tag(payload, 'scene') || (tag(payload, 'goal') ? '' : plain(payload));
        const rawGoal = tag(payload, 'goal');
        // TASK is a legacy convention: split it out so the model sees an explicit target.
        const legacyGoal = /\bTASK\s*:\s*([^\n<]+)/i.exec(fallback)?.[1] || '';
        const description = (tag(payload, 'scene') || tag(payload, 'internal') || fallback).replace(/\bTASK\s*:\s*[^\n<]*/ig, '').trim();
        stage.steps.push({
            n: Number(attr(m[2], 'n')) || stage.steps.length + 1,
            title: clean(attr(m[2], 'title') || tag(payload, 'display') || `Шаг ${stage.steps.length + 1}`),
            scene: description || clean(rawGoal),
            goal: clean(rawGoal || legacyGoal || description),
            stop: clean(tag(payload, 'stop')),
        });
    }
    stage.steps.sort((a, b) => a.n - b.n);
    const ch = /<choice\b[^>]*>([\s\S]*?)<\/choice\s*>/i.exec(body);
    if (ch) {
        const question = clean(tag(ch[1], 'question')) || 'Как поступить?';
        const options = [];
        const ro = /<option\b([^>]*)>([\s\S]*?)<\/option\s*>/gi;
        let o;
        while ((o = ro.exec(ch[1]))) {
            if (attr(o[1], 'to') && plain(o[2])) options.push({ to: attr(o[1], 'to'), label: plain(o[2]), note: attr(o[1], 'note') });
        }
        if (options.length) stage.choice = { question, options };
    }
    return stage;
}
export function collect(entries) {
    const story = { stages: {}, order: [], warnings: [] };
    for (const entry of entries || []) {
        if (!entry || entry.enabled === false) continue;
        const text = String(entry.content || '');
        const matched = [];
        // Simple new form: <stage id="2a"> ... </stage>
        const simple = /<stage\b([^>]*)>([\s\S]*?)<\/stage\s*>/gi;
        let m;
        while ((m = simple.exec(text))) matched.push({ id: attr(m[1], 'id'), body: m[2] });
        // Legacy: <stage_2a>... and <stage_fin id="fin_1">...
        const legacy = /<stage_([^\s>]+)([^>]*)>([\s\S]*?)<\/stage_\1\s*>/gi;
        while ((m = legacy.exec(text))) {
            let id = m[1];
            if (key(id) === 'fin' && attr(m[2], 'id')) id = attr(m[2], 'id');
            matched.push({ id, body: m[3] });
        }
        for (const item of matched) {
            if (!item.id) { story.warnings.push('Стадия без id пропущена'); continue; }
            const st = parseStage(item.id, item.body);
            const k = key(st.id);
            if (story.stages[k]) story.warnings.push(`Повторная стадия ${st.id} перезаписала предыдущую`);
            else story.order.push(k);
            story.stages[k] = st;
        }
    }
    for (const k of story.order) {
        const st = story.stages[k];
        for (const option of st.choice?.options || []) if (!story.stages[key(option.to)]) story.warnings.push(`Из ${st.id} нет цели перехода ${option.to}`);
        if (st.next && !story.stages[key(st.next)]) story.warnings.push(`Из ${st.id} нет следующей стадии ${st.next}`);
        if (!st.ending && !st.steps.length && !st.choice && !st.next) story.warnings.push(`Пустая стадия ${st.id}`);
    }
    return story;
}
export function startingStage(story) {
    return story.stages['1'] ? '1' : (story.order.find(k => !story.stages[k].ending) || story.order[0] || '');
}
export function createState(book, story) {
    return { v: 2, src: { name: book }, stage: startingStage(story), step: 1,
        hist: [], pending: false, done: false, mode: 'self', reviewProfile: '', depth: 0, beatSeen: false, lastReply: null, warning: '', lastCheck: '' };
}
export function stageFor(state, story) { return story.stages[key(state.stage)] || null; }
export function snapshot(state) {
    const { stage, step, hist, pending, done, warning, lastCheck, beatSeen } = state;
    return JSON.parse(JSON.stringify({ stage, step, hist, pending, done, warning, lastCheck, beatSeen }));
}
export function restore(state, snap) { Object.assign(state, JSON.parse(JSON.stringify(snap))); }
export function gotoStage(state, story, id) {
    const stage = story.stages[key(id)];
    if (!stage) throw new Error(`Не найдена стадия ${id}`);
    Object.assign(state, { stage: stage.id, step: 1, pending: false, done: false, warning: '', lastCheck: '', beatSeen: false });
    if (!stage.ending && !stage.steps.length) return stageEnd(state, story);
    return stage.ending ? 'final' : 'stage';
}
function stageEnd(state, story) {
    const stage = stageFor(state, story);
    if (!stage) { state.done = true; return 'end'; }
    if (stage.choice) { state.pending = true; return 'choice'; }
    if (stage.next) return gotoStage(state, story, stage.next);
    state.done = true; return 'end';
}
export function advance(state, story) {
    const stage = stageFor(state, story);
    if (!stage || state.pending || state.done) return 'none';
    if (stage.ending) { state.done = true; return 'end'; }
    state.step++; state.beatSeen = false;
    if (state.step > stage.steps.length) { state.step = stage.steps.length; return stageEnd(state, story); }
    return 'step';
}
export function choose(state, story, index) {
    const st = stageFor(state, story);
    if (!state.pending || !st?.choice?.options[index]) throw new Error('Нет доступного варианта выбора');
    const option = st.choice.options[index];
    if (!story.stages[key(option.to)]) throw new Error(`В лорбуке отсутствует стадия ${option.to}`);
    state.hist.push({ stage: st.id, label: option.label, note: option.note, to: option.to, question: st.choice.question });
    return gotoStage(state, story, option.to);
}
export function back(state, story) {
    const st = stageFor(state, story);
    if (state.pending) { state.pending = false; state.beatSeen = false; return 'step'; }
    if (st && !st.ending && state.step > 1) { state.step--; state.done = false; state.beatSeen = false; return 'step'; }
    if (state.hist.length) {
        const last = state.hist.pop();
        state.stage = last.stage; state.pending = true; state.done = false;
        state.step = Math.max(1, stageFor(state, story)?.steps.length || 1); state.beatSeen = true;
        return 'choice';
    }
    return 'none';
}
const xmlSafe = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function injection(state, story) {
    const st = stageFor(state, story);
    if (!st || state.done) return '';
    const expectedBeat = st.ending ? '1/1' : `${state.step}/${st.steps.length}`;
    const lines = [
        '<novel_engine>',
        'SYSTEM-LEVEL NARRATIVE CONTRACT: You are the performer of a locked branching script, NOT its author.',
        'The extension alone controls stages, beats, and branching choices. The player chooses branches with external buttons.',
        'Write compelling, natural fiction and character dialogue, but do not add or reveal new canonical plot events.',
        'Never invent discoveries, clues, threats, arrivals, resolutions, timeskips, or actions belonging to unassigned beats.',
        'ONE REPLY MAY ADDRESS AT MOST THE CURRENT BEAT. A beat may take MULTIPLE replies. NEVER complete two beats in one reply.',
        'If the objective is reached: STOP at the specified stopping point. Do not follow the consequence into the next scene.',
        'Do not act for the player, choose their option, reveal future beats, or print interactive choices in story prose.',
        'Do not infer forthcoming events from conventional story logic. Unspecified future events are UNKNOWN, not permission.',
        'Descriptions, emotions, and non-consequential dialogue are allowed as long as the current beat boundaries are maintained.',
        'Your FINAL RESPONSE CONTENT must begin with a concise <nv_state> block. Place it AFTER any private reasoning; never put it inside <think> or the reasoning channel.',
        'Do not emit introductory remarks, tool announcements, or untagged planning before <nv_state>. If you use reasoning markup, close it before the header.',
        'Use the EXACT stage and beat below on separate lines. Replace only the goal and limit descriptions with short summaries of the assigned beat.',
        `Format exactly:\n<nv_state>\nstage: ${st.id}\nbeat: ${expectedBeat}\ngoal: brief immediate goal\nlimit: immediate stopping boundary\n</nv_state>`,
        'After </nv_state>, write the in-world prose. Never explain or mention the engine.',
        `<active_stage id="${xmlSafe(st.id)}" name="${xmlSafe(st.name)}">`,
    ];
    if (state.hist.length) {
        lines.push('<past_choices>');
        state.hist.forEach(h => lines.push(`${xmlSafe(h.stage)}: ${xmlSafe(h.label)}${h.note ? ' (' + xmlSafe(h.note) + ')' : ''}`));
        lines.push('</past_choices>');
    }
    if (st.ending) {
        lines.push('ENDING BEAT: write the ending based solely on this authorized outcome. Finish the story; create no further plots.',
            `<outcome>${xmlSafe(st.endingText)}</outcome>`);
    } else if (state.pending) {
        lines.push('A branch choice is pending. Do not write another story response until the player presses a choice button.');
    } else {
        const beat = st.steps[state.step - 1];
        if (!beat) return '';
        lines.push(`<active_beat index="${state.step}" total="${st.steps.length}">`,
            `<title>${xmlSafe(beat.title)}</title>`,
            `<scene>${xmlSafe(beat.scene)}</scene>`,
            `<goal>${xmlSafe(beat.goal)}</goal>`,
            `<stop>${xmlSafe(beat.stop || 'Stop immediately once this beat objective has been fulfilled; do not start a new event.')}</stop>`,
            '</active_beat>',
            'IMPORTANT: If you finish the goal before exhausting your reply budget, end the reply early. Do NOT fill remaining tokens with future story events.');
    }
    if (state.mode === 'self') {
        lines.push(
            'AFTER the final sentence of your prose, add this tiny self-check as the LAST output. Do not invent facts to justify it:',
            '<nv_check>\ncomplete: yes/no\noverrun: yes/no\n</nv_check>',
            'Set complete=yes ONLY when the current beat goal is actually accomplished in the prose. Set overrun=yes if the prose executes any later beat or violates <stop>. If unsure, use complete=no or overrun=yes.',
            'This is a FREE self-report, NOT an independent validation. The display-only Regex filter hides it from the reader.',
        );
    }
    lines.push('</active_stage>', '</novel_engine>');
    return lines.join('\n');
}
// Compatibility is deliberately narrow: only known service announcements at the
// start of the message, not arbitrary prose preceding a quoted technical tag.
const PREFIX_MAX = 800;
function knownServicePrefix(prefix) {
    const text = prefix.trim();
    if (!text || text.length > PREFIX_MAX || /[<>\r\n]/.test(text)) return false;
    // Observed Opus form: "I'll read the attached context file first" (optional
    // period), optionally followed by a context recap and a beat announcement.
    // Some providers concatenate sentences with no intervening whitespace.
    const intro = /^I(?:'ll|’ll| will) read the attached context file first\.?\s*/i.exec(text);
    if (intro) {
        let rest = text.slice(intro[0].length);
        if (!rest) return true;
        const recap = /^The context shows [^.!?<>]+[.!?]\s*/i.exec(rest);
        if (recap) rest = rest.slice(recap[0].length);
        if (!rest) return true;
        return /^I(?:'ll|’ll| will) write beat \d+\s*\/\s*\d+\s*:[^.!?<>]+[.!?]$/i.test(rest);
    }
    // A standalone, explicitly technical beat announcement is also recognizable.
    return /^I(?:'ll|’ll| will) write beat \d+\s*\/\s*\d+\s*:[^.!?<>]+[.!?]$/i.test(text);
}
function stripServicePrefix(text) {
    const head = text.slice(0, PREFIX_MAX + 32);
    const boundary = /(?:```(?:xml|text)?[ \t]*\r?\n[ \t]*)?<nv_state\b|<\/?(?:think|thinking|reasoning|analysis)\b/i.exec(head);
    if (!boundary || boundary.index === 0 || !knownServicePrefix(text.slice(0, boundary.index))) return text;
    return text.slice(boundary.index).trimStart();
}
export function stripReasoningPrefix(message) {
    let text = String(message ?? '').replace(/^\uFEFF/, '').trimStart();
    let serviceRemoved = false;
    for (let i = 0; i < 4; i++) {
        const prior = text;
        if (!serviceRemoved) {
            const stripped = stripServicePrefix(text);
            serviceRemoved = stripped !== text;
            text = stripped;
        }
        text = text.replace(/^<(think|thinking|reasoning|analysis)\b[^>]*>[\s\S]*?<\/\1\s*>\s*/i, '');
        text = text.replace(/^<\/(?:think|thinking|reasoning|analysis)\s*>\s*/i, '');
        if (text === prior) break;
    }
    return text;
}
// Other extensions can append invisible metadata, but never accept actual prose
// after the self-check. Keep this rule identical to the previous hotfix.
function withoutTrailingMetadata(text) {
    let tail = text.replace(/[\s\u200B-\u200D\uFEFF]+$/, '');
    while (tail.endsWith('-->')) {
        const start = tail.lastIndexOf('<!--');
        if (start < 0 || tail.indexOf('-->', start) !== tail.length - 3) break;
        tail = tail.slice(0, start).replace(/[\s\u200B-\u200D\uFEFF]+$/, '');
    }
    return tail;
}
function tagCount(text, name) {
    return [...text.matchAll(new RegExp('<(/?)' + name + '\\b', 'gi'))].reduce((count, m) => {
        count[m[1] ? 'close' : 'open']++;
        return count;
    }, { open: 0, close: 0 });
}
function fields(body, names) {
    const result = {};
    for (const name of names) {
        const matches = [...body.matchAll(new RegExp('^[ \\t]*' + name + '[ \\t]*:[ \\t]*([^\\r\\n]*)', 'gim'))];
        if (matches.length !== 1 || !matches[0][1].trim()) return null;
        result[name] = matches[0][1].trim();
    }
    return result;
}
export function extractState(message) {
    const original = stripReasoningPrefix(message);
    const matched = /^(?:```(?:xml|text)?[ \t]*\r?\n[ \t]*)?<nv_state\b[^>]*>([\s\S]*?)<\/nv_state\s*>[ \t]*(?:\r?\n[ \t]*```)?[ \t]*(?:\r?\n)*/i.exec(original);
    const invalid = reason => ({ cleanText: original, header: null, valid: false, reason });
    if (!matched) {
        if (/^(?:```(?:xml|text)?[ \t]*\r?\n[ \t]*)?<nv_state\b/i.test(original)) return invalid('незакрытый <nv_state>');
        if (/<nv_state\b/i.test(original)) return invalid('<nv_state> найден после нераспознанного текста или размышлений');
        return invalid('нет <nv_state> в финальном ответе');
    }
    const cleanText = original.slice(matched[0].length).trimStart();
    const counts = tagCount(withoutTrailingMetadata(original), 'nv_state');
    if (counts.open !== 1 || counts.close !== 1) return invalid('повторный или лишний тег <nv_state>');
    // Accept the legacy one-line example without weakening ID verification.
    const body = matched[1].replace(/^([ \t]*stage[ \t]*:[ \t]*[^|\r\n]+?)[ \t]*\|[ \t]*(beat[ \t]*:[ \t]*\d+[ \t]*\/[ \t]*\d+[ \t]*)$/gim, '$1\n$2');
    const f = fields(body, ['stage', 'beat', 'goal', 'limit']);
    const beat = /^(\d+)\s*\/\s*(\d+)$/.exec(f?.beat || '');
    const header = f ? { stage: f.stage, beat: beat ? Number(beat[1]) : null,
        total: beat ? Number(beat[2]) : null, goal: f.goal, limit: f.limit } : null;
    const valid = !!f && !!beat && header.beat > 0 && header.total >= header.beat && Number.isSafeInteger(header.total);
    return { cleanText, header, valid, reason: valid ? '' : 'неполный или неоднозначный <nv_state>' };
}
export function extractSelfCheck(text) {
    const original = String(text ?? '');
    const trimmed = withoutTrailingMetadata(original);
    const invalid = reason => ({ cleanText: original, valid: false, complete: null, overrun: null, reason });
    const counts = tagCount(trimmed, 'nv_check');
    if (counts.open > 1 || counts.close > 1) return invalid('повторный или лишний тег <nv_check>');
    const m = /<nv_check\b[^>]*>([\s\S]*?)<\/nv_check\s*>$/i.exec(trimmed);
    if (!m) return invalid('нет завершающего <nv_check>');
    const f = fields(m[1], ['complete', 'overrun']);
    const boolean = v => /^(yes|true|1|да)$/i.test(v) ? true : /^(no|false|0|нет)$/i.test(v) ? false : null;
    const complete = boolean(f?.complete), overrun = boolean(f?.overrun);
    const valid = complete !== null && overrun !== null;
    return { cleanText: trimmed.slice(0, m.index).trimEnd(), valid,
        complete, overrun, reason: valid ? '' : 'некорректный или неоднозначный <nv_check>' };
}
export function parseGeneratedReply(message) {
    const state = extractState(message);
    const check = extractSelfCheck(state.cleanText);
    return { ...state, cleanText: check.cleanText, check };
}
export function headerMatches(extracted, state, story) {
    const st = stageFor(state, story);
    const expectedCount = st?.ending ? 1 : st?.steps.length;
    const expectedIndex = st?.ending ? 1 : state.step;
    return !!extracted.valid && key(extracted.header.stage) === key(state.stage) &&
        extracted.header.beat === expectedIndex && extracted.header.total === expectedCount;
}
export function judgePrompt(state, story, response, header = null, recent = []) {
    const st = stageFor(state, story), beat = st?.steps[state.step - 1];
    if (!beat) return '';
    const later = st.steps.slice(state.step).map((b, i) => `${state.step + i + 1}: ${b.title} / ${b.goal} / ${b.scene}`).join('\n').slice(0, 4500);
    return [
        'You are a plot-continuity auditor. Evaluate the STORY TEXT, not literary style, phrasing, or formatting.',
        `Authorized stage: ${st.id}. Authorized beat ${state.step}/${st.steps.length}: ${beat.title}`,
        `Current goal: ${beat.goal}`, `Authorized scene: ${beat.scene}`,
        `Stop boundary: ${beat.stop || 'Do not start another beat.'}`,
        `Forbidden future beats (for reference only):\n${later || '(none)'}`,
        `Generated technical goal (may be absent): ${header?.goal || '(missing)'}`,
        'Do not fail alignment because the technical goal is paraphrased, the header is missing, or the prose includes natural dialogue, travel within the authorized scene, or incidental details.',
        'Mark aligned=false only if the REPLY contradicts the authorized beat. Mark overrun=true only if a specific future plot event or stop-boundary violation actually occurs in the prose, not merely because it is mentioned in a thought or plan.',
        'When overrun=true, provide evidence: a verbatim quotation of at least 12 characters from the story that demonstrates the violation. If there is no exact quotation, set overrun=false.',
        'Judge complete=true only when the current goal is accomplished by the end of the prose. When uncertain, complete=false.',
        'Return ONLY JSON: {"aligned":true,"complete":false,"overrun":false,"evidence":"","reason":"short explanation"}. No Markdown.',
        'Previous conversation (up to 3 messages; current reply below; no reasoning):\n' + recent.map(r => r.role + ': ' + String(r.text || '').slice(0, 1400)).join('\n\n'),
        'Character response to audit:\n' + String(response || '').slice(0, 7000),
    ].join('\n\n');
}
export function judgeResult(raw) {
    try {
        const obj = JSON.parse(String(raw).match(/\{[\s\S]*\}/)?.[0] || '');
        if (typeof obj.aligned === 'boolean' && typeof obj.complete === 'boolean' && typeof obj.overrun === 'boolean')
            return {
                valid: true, aligned: obj.aligned, complete: obj.complete,
                overrun: obj.overrun, evidence: clean(obj.evidence).slice(0, 250),
                reason: clean(obj.reason).slice(0, 250),
            };
    } catch (e) { /* Bad validator output must not condemn valid story prose. */ }
    return { valid: false, aligned: null, complete: false, overrun: false,
        evidence: '', reason: 'Проверяющий вернул некорректный JSON' };
}
