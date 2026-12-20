/* A story session starts at a checkpoint. Only the active variants can extend
 * its chain. A manual operation belongs to the event immediately before it. */
import { advance, back, choose, createState, gotoStage, restore, snapshot, stageFor } from './engine.mjs';

export const MOD = 'novella_choice';
const BASE = MOD + '_baseline';
const copy = structuredClone;
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const assistant = m => m && !m.is_user && !m.is_system;

function id() {
    // randomUUID is unavailable on some non-HTTPS ST installations.
    return Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
}

// Compatible with 2.0.5. This is a change detector, never the identity of a reply.
function hash(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return String(h);
}

function requireData(ok, detail = 'повреждены снимки состояния', messageIndex) {
    if (ok) return;
    const hint = messageIndex === undefined
        ? 'Проверь историю или восстанови резервную копию чата.'
        : 'Если текст менялся, верни исходный ответ или выбери проверенный свайп.';
    const error = new Error('Не удалось восстановить сюжет: ' + detail + '. Генерация приостановлена. ' + hint);
    // Let the view display verified earlier decisions without accepting a partial state.
    if (messageIndex !== undefined) error.messageIndex = messageIndex;
    throw error;
}

function validateSnapshot(s, story) {
    const stage = s && stageFor(s, story);
    requireData(stage && Number.isInteger(s.step) && s.step >= 1 && s.step <= Math.max(1, stage.steps.length)
        && Array.isArray(s.hist) && s.hist.every(h => h && typeof h.to === 'string' && typeof h.label === 'string')
        && ['pending', 'done', 'beatSeen'].every(k => typeof s[k] === 'boolean')
        && typeof s.warning === 'string' && typeof s.lastCheck === 'string'
        && (!s.pending || (stage.choice && !s.done)));
}

function messageSignature(audit, text) {
    return audit.id + '|' + hash(text);
}

function checksum(event) {
    const { checksum: ignored, ...data } = event;
    return hash(JSON.stringify(data));
}

function swipeData(msg) {
    return msg?.swipe_info?.[msg.swipe_id ?? 0];
}

export function readAudit(msg) {
    return swipeData(msg)?.extra?.[MOD] ?? msg?.extra?.[MOD];
}

export function matchesReplyText(msg, audit = readAudit(msg)) {
    return !!audit && typeof msg.mes === 'string' && audit.signature === messageSignature(audit, msg.mes);
}

export function writeAudit(msg, audit) {
    audit.checksum = checksum(audit);
    (msg.extra ??= {})[MOD] = audit;
    delete msg.extra[BASE];
    const info = swipeData(msg);
    if (info) {
        (info.extra ??= {})[MOD] = copy(audit);
        delete info.extra[BASE];
    }
    // Non-streaming saveReply creates the swipe_info entry from extra later.
}

export function finalizeInterrupted(msg, auditId) {
    const audit = readAudit(msg);
    if (!audit?.interrupted || audit.id !== auditId || audit.actions.length) return;
    requireData(audit.checksum === checksum(audit));
    audit.signature = messageSignature(audit, msg.mes);
    writeAudit(msg, audit);
}

function markBaseline(msg, session) {
    // Recognize pre-session messages even if the user deletes/renumbers them.
    // Preserve any older session's audits.
    (msg.extra ??= {})[BASE] = session;
    for (const info of msg.swipe_info ?? []) {
        if (info) (info.extra ??= {})[BASE] = session;
    }
}

export function startSession(state, chat) {
    const root = { version: 1, id: id(), initial: snapshot(state), actions: [] };
    root.checksum = checksum(root);
    for (const msg of chat) if (assistant(msg)) markBaseline(msg, root.id);
    state.timeline = root;
}

function createAudit(root, parent, text, data) {
    const audit = { ...data, session: root.id, parent, id: id(), actions: [] };
    audit.signature = messageSignature(audit, text);
    audit.checksum = checksum(audit);
    return audit;
}

function applyAction(s, story, kind, value) {
    switch (kind) {
        case 'choice': choose(s, story, value); s.beatSeen = false; break;
        case 'next':
            if (!s.beatSeen && !stageFor(s, story)?.ending) {
                throw new Error('Для этого шага ещё не было ответа модели. Сначала получи хотя бы один ответ.');
            }
            advance(s, story); s.warning = ''; s.lastCheck = 'Ручной переход'; break;
        case 'back': back(s, story); s.warning = ''; s.lastCheck = ''; break;
        case 'goto': gotoStage(s, story, value); break;
        default: requireData(false);
    }
}

function addAction(event, before, story, kind, value) {
    const after = copy(before);
    applyAction(after, story, kind, value);
    event.actions.push({ id: id(), parent: event.actions.at(-1)?.id ?? event.id, kind, value, after });
    event.checksum = checksum(event);
}

// The old format did not record button presses. Only bridge two consecutive
// snapshots when one exact, verifiable choice explains the entire difference.
function bridgeLegacyChoice(event, from, to, story) {
    if (equal(from, to)) return;
    const options = stageFor(from, story)?.choice?.options;
    const index = options?.findIndex(o => o.to === to.hist.at(-1)?.to && o.label === to.hist.at(-1)?.label);
    requireData(from.pending && index >= 0, 'не хватает истории ручных переходов v2.0.5');
    addAction(event, from, story, 'choice', index);
    requireData(equal(event.actions.at(-1).after, to), 'не подтверждён выбор v2.0.5');
}

function legacyVariant(root, parent, old, text, index, sid, story) {
    requireData(!old?.session && typeof text === 'string' && old?.signature === index + '|' + sid + '|' + hash(text),
        'не совпадает вариант ответа v2.0.5');
    validateSnapshot(old.before, story);
    validateSnapshot(old.after, story);
    return createAudit(root, parent, text, { ...old, legacySignature: old.signature });
}

export function migrate(state, story, chat) {
    if (state.timeline !== undefined) return false;
    const initial = snapshot(createState(state.src.name, story));
    const root = { version: 1, id: id(), initial, actions: [] };
    const plan = [];
    let previous = root, from = initial;
    validateSnapshot(state, story);
    for (const [index, msg] of chat.entries()) {
        if (!assistant(msg)) continue;
        const old = readAudit(msg);
        if (!old && !plan.length) continue;
        const audit = legacyVariant(root, null, old, msg.mes, index, msg.swipe_id ?? 0, story);
        bridgeLegacyChoice(previous, from, audit.before, story);
        audit.parent = previous.actions.at(-1)?.id ?? previous.id;
        const variants = [];
        for (const [sid, info] of (msg.swipe_info ?? []).entries()) {
            if (sid === (msg.swipe_id ?? 0) || !info?.extra?.[MOD]) continue;
            const other = info.extra[MOD];
            if (other.signature !== index + '|' + sid + '|' + hash(String(msg.swipes?.[sid]))
                || !other.after || !equal(other.before, audit.before) || other.session) continue;
            variants.push([info, legacyVariant(root, audit.parent, other, msg.swipes[sid], index, sid, story)]);
        }
        plan.push({ msg, index, audit, variants });
        previous = audit;
        from = audit.after;
    }
    const last = plan.at(-1);
    requireData(last ? state.lastReply?.index === last.index && state.lastReply.signature === last.audit.legacySignature
        && equal(state.lastReply.before, last.audit.before) && equal(state.lastReply.after, last.audit.after)
        : !state.lastReply, 'нет подтверждения последнего ответа v2.0.5');
    bridgeLegacyChoice(previous, from, snapshot(state), story);

    // Do not partially upgrade a chat if any link was ambiguous.
    root.checksum = checksum(root);
    for (const msg of chat.slice(0, plan[0]?.index ?? chat.length)) if (assistant(msg)) markBaseline(msg, root.id);
    for (const { msg, audit, variants } of plan) {
        writeAudit(msg, audit);
        for (const [info, other] of variants) info.extra[MOD] = other;
    }
    state.timeline = root;
    return true;
}

function followActions(event, snap, story) {
    let head = event.id;
    for (const action of event.actions) {
        requireData(action.parent === head && action.id);
        const next = copy(snap);
        applyAction(next, story, action.kind, action.value);
        requireData(equal(next, action.after), 'изменился сохранённый переход');
        snap = next;
        head = action.id;
    }
    return { head, snap };
}

/** Read-only projection. end is exclusive, so replacement prompts and replies
 * can use the same prefix without rolling back live chat metadata. */
export function project(state, story, chat, end = chat.length) {
    const root = state.timeline;
    requireData(root?.version === 1 && root.id && root.checksum === checksum(root));
    validateSnapshot(root.initial, story);
    let cursor = followActions(root, root.initial, story);
    let lastReply = null;
    const seen = new Set([root.id]);
    for (let index = 0; index < end; index++) {
        const msg = chat[index];
        if (!assistant(msg)) continue;
        const a = readAudit(msg);
        if (msg.extra?.[BASE] === root.id && a?.session !== root.id) continue;
        const duplicate = msg.swipe_info?.some((info, sid) =>
            sid !== (msg.swipe_id ?? 0) && info?.extra?.[MOD]?.id === a?.id && a?.id);
        requireData(a?.session === root.id && a.id && !duplicate && !seen.has(a.id) && a.checksum === checksum(a)
            && matchesReplyText(msg, a),
            'нет достоверной проверки ответа №' + (index + 1), index);
        seen.add(a.id);
        // Earlier variant changed or a middle reply disappeared. Its descendants
        // cannot contribute, even when their stage and step happen to coincide.
        if (a.parent !== cursor.head) continue;
        requireData(equal(a.before, cursor.snap), 'не совпадает исходное состояние ответа');
        validateSnapshot(a.after, story);
        cursor = followActions(a, a.after, story);
        lastReply = { index, id: a.id, signature: a.signature, before: a.before, after: a.after };
    }
    return { ...cursor, lastReply };
}

export function reconcile(state, story, chat) {
    const cursor = project(state, story, chat);
    const changed = !equal(snapshot(state), cursor.snap) || !equal(state.lastReply, cursor.lastReply);
    restore(state, cursor.snap);
    state.lastReply = copy(cursor.lastReply);
    return { ...cursor, changed };
}

export function recordAction(state, story, chat, kind, value) {
    const { snap, lastReply } = project(state, story, chat);
    const msg = lastReply && chat[lastReply.index];
    const event = msg ? readAudit(msg) : state.timeline;
    addAction(event, snap, story, kind, value);
    if (msg) writeAudit(msg, event);
    reconcile(state, story, chat);
}

export function recordReply(state, msg, cursor, data) {
    const audit = createAudit(state.timeline, cursor.head, msg.mes, { ...data, before: copy(cursor.snap) });
    writeAudit(msg, audit);
    return audit;
}
