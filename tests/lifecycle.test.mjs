// Exercise the real entry point, interceptor, panel handlers and saved JSON.
// Event order follows ST 1.16.0 (0cb193c11) public/script.js: Generate,
// saveReply, StreamingProcessor, swipe, deleteSwipe and getChatResult.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { setImmediate as flush } from 'node:timers/promises';
import { collect, createState, snapshot, advance, choose } from '../engine.mjs';

const book = { entries: [{ content: `
<stage id="1">
 <beat title="First">Start</beat><beat title="Environmental hazard">Look</beat>
 <beat title="Suspect activity">Wait</beat>
 <choice><question>What next?</question><option to="2a">Evacuate</option><option to="end">Leave</option></choice>
</stage>
<stage id="2a">
 <beat title="Perimeter lockdown">Secure</beat><beat title="Suspect pursuit">Follow</beat>
 <choice><question>Finish the route?</question><option to="end">Finish</option></choice>
</stage>
<stage id="end"><outcome>Safe</outcome><end/></stage>` }] };
function reply(n, complete = 'yes', stage = '1', count = { '1': 3, '2a': 2, end: 1 }[stage]) {
    return `<nv_state>\nstage: ${stage}\nbeat: ${n}/${count}\ngoal: test\nlimit: stop\n</nv_state>
Story text.
<nv_check>\ncomplete: ${complete}\noverrun: no\n</nv_check>`;
}
const key = 'novella_choice';
const chat = [], warnings = [], requests = [];
const state = () => context.chatMetadata[key];
const last = () => chat.at(-1);
const json = value => JSON.parse(JSON.stringify(value));
let saved, prompt, reviewer;
function save() { saved = json({ chat, metadata: context.chatMetadata }); }
function review(complete) { return JSON.stringify({ aligned: true, complete, overrun: false }); }

// Small DOM double for the ST message structure. Keep each row while its
// message is present, including when ST renumbers it or switches its swipe.
class Element {
    children = [];
    handlers = {};
    attributes = {};
    value = '';
    constructor(className = '') { this.className = className; }
    get isConnected() { return this === node('chat') || !!this.parentNode?.isConnected; }
    get nextElementSibling() { return this.parentNode.children[this.parentNode.children.indexOf(this) + 1]; }
    append(...items) {
        for (const child of items) this.insertBefore(child, null);
    }
    insertBefore(child, ref) {
        child.remove();
        child.parentNode = this;
        this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, child);
    }
    after(child) { this.parentNode.insertBefore(child, this.nextElementSibling); }
    remove() {
        if (!this.parentNode) return;
        this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
        this.parentNode = null;
    }
    replaceChildren(...items) {
        for (const child of [...this.children]) child.remove();
        this.append(...items);
    }
    addEventListener(event, fn) { this.handlers[event] = fn; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name]; }
    insertAdjacentHTML(_, html) { this.html = html; }
    matches(selector) {
        if (selector === '.mes[mesid]') return this.className === 'mes';
        if (selector.startsWith(':scope > .mes_block > ')) {
            return selector.endsWith('.' + this.className) && this.parentNode?.className === 'mes_block';
        }
        return selector.split(', ').includes('.' + this.className);
    }
    querySelectorAll(selector) {
        return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}
const nodes = {};
const node = id => nodes[id] ??= new Element();
const messages = new WeakMap();
function row(msg = last()) {
    if (!messages.has(msg)) {
        const el = new Element('mes'), block = new Element('mes_block');
        block.append(new Element('mes_text'), new Element('mes_media_wrapper'));
        el.append(block);
        messages.set(msg, el);
    }
    return messages.get(msg);
}
function displayChat() {
    const rows = chat.map((msg, index) => {
        const el = row(msg);
        el.setAttribute('mesid', index);
        return el;
    });
    node('chat').replaceChildren(...rows);
    return rows;
}
function buttons(msg = last()) { return row(msg).querySelectorAll('.nv2-option'); }
let observeChat;
globalThis.MutationObserver = class {
    constructor(fn) { observeChat = fn; }
    observe(target) { assert.equal(target, node('chat')); }
};
globalThis.document = {
    body: new Element(), createElement: () => new Element(),
    querySelector: selector => displayChat()[Number(selector.match(/mesid="(\d+)"/)?.[1])],
    querySelectorAll: selector => selector === '#chat .mes[mesid]' ? displayChat() : [],
    getElementById: id => id === 'nv2-panel' ? null : node(id),
};
globalThis.Option = class extends Element { constructor(text, value) { super(); Object.assign(this, { text, value }); } };
globalThis.window = globalThis;
const windowEvents = new Map();
globalThis.addEventListener = (name, fn) => windowEvents.set(name, fn);
globalThis.toastr = { warning: w => warnings.push(w), error: w => warnings.push(w), success() {}, info() {} };
globalThis.jQuery = fn => fn();
const listeners = new Map();
async function emit(event, ...args) { await listeners.get(event)?.(...args); }
const context = {
    chat, chatMetadata: {}, chatId: 'A', world_names: ['test'], loadWorldInfo: async () => book,
    event_types: new Proxy({}, { get: (_, event) => event }),
    eventSource: { on(event, fn) { listeners.set(event, fn); } },
    setExtensionPrompt(name, value, position, depth, scan, role) {
        assert.deepEqual([name, position, scan, role], [key, 1, false, 0]);
        prompt = { value, depth };
    },
    saveMetadata: save,
    generateRaw(options) { requests.push(options); return reviewer(); },
};
globalThis.SillyTavern = { getContext: () => context };
registerHooks({
    resolve(specifier, options, next) {
        if (specifier === '../../shared.js') return {
            shortCircuit: true,
            url: 'data:text/javascript,export const ConnectionManagerRequestService={getSupportedProfiles:()=>[]}',
        };
        return next(specifier, options);
    },
});
await import('../index.js');
await flush();

async function click(id) { await node('nv2-' + id).handlers.click(); await flush(); }
async function change(id, value) {
    const el = node('nv2-' + id);
    el.value = value;
    await el.handlers.change();
}
async function select(index = 0) {
    const button = node('chat').querySelectorAll('.nv2-option').filter(b => !b.disabled)[index];
    assert.ok(button?.isConnected, 'expected a live option inside the chat');
    button.handlers.click();
    await flush();
}
async function load(data, chatId = 'A') {
    // ST reuses the array even when the chat ID changes.
    saved = json(data);
    chat.splice(0, chat.length, ...json(data.chat));
    context.chatId = chatId;
    context.chatMetadata = json(data.metadata);
    context.streamingProcessor = null;
    await emit('CHAT_CHANGED', chatId);
    if (chat.length === 1) await emit('MESSAGE_RECEIVED', 0, 'first_message');
}
async function start(chatId = 'A') {
    requests.length = warnings.length = 0;
    reviewer = () => review(true);
    await load({ chat: [{ mes: 'Greeting', extra: {} }], metadata: {} }, chatId);
    node('nv2-book').value = 'test';
    await click('start');
    assert.equal(state().step, 1);
}
function sync(msg) {
    msg.swipe_id ??= 0;
    (msg.swipes ??= [])[msg.swipe_id] = msg.mes;
    (msg.swipe_info ??= [])[msg.swipe_id] = { extra: json(msg.extra) };
}
async function swipeTo(sid, msg = last()) {
    msg.swipe_id = sid;
    msg.mes = msg.swipes[sid];
    msg.extra = json(msg.swipe_info[sid].extra);
    await emit('MESSAGE_SWIPED', chat.indexOf(msg));
    save();
}
async function deleteSwipe(sid) {
    const msg = last();
    msg.swipes.splice(sid, 1);
    msg.swipe_info.splice(sid, 1);
    const newSwipeId = Math.min(sid, msg.swipes.length - 1);
    await emit('MESSAGE_SWIPE_DELETED', { messageId: chat.length - 1, swipeId: sid, newSwipeId });
    await swipeTo(newSwipeId);
}
async function remove(count, at = chat.length - count) {
    chat.splice(at, count);
    save(); // bulk delete persists *before* notifying extensions
    await emit('MESSAGE_DELETED', chat.length);
}
async function begin(type = 'normal', blocked = false) {
    if (type === 'swipe') {
        sync(last());
        last().swipe_id = last().swipes.length;
        await emit('MESSAGE_SWIPED', chat.length - 1);
    }
    await emit('GENERATION_STARTED', type, {}, false);
    await emit('GENERATION_AFTER_COMMANDS', type, {}, false);
    if (type === 'regenerate' && !last()?.is_user) {
        chat.pop();
        await emit('MESSAGE_DELETED', chat.length);
    }
    if (type === 'normal') chat.push({ is_user: true, mes: 'Go' });
    let aborted = false;
    const history = type === 'swipe' ? chat.slice(0, -1) : chat.slice();
    await window.novellaChoiceBeforeGenerate(history, 8192, stop => { aborted = stop; }, type);
    assert.equal(aborted, blocked, warnings.join('\n'));
    if (aborted) await emit('GENERATION_ENDED', chat.length);
    return prompt.value;
}
async function finish(text, type = 'normal', stream = true) {
    if (type === 'swipe') last().swipes.length++;
    else if (type !== 'continue') chat.push({ extra: {}, is_user: false });
    const msg = last(), index = chat.length - 1;
    if (stream) {
        context.streamingProcessor = { isFinished: false, isStopped: false };
        msg.mes = '...';
        sync(msg);
        await emit('STREAM_TOKEN_RECEIVED', text.slice(0, 10));
        msg.mes = text;
        sync(msg);
        context.streamingProcessor.isFinished = true;
        await emit('GENERATION_ENDED', chat.length);
    } else msg.mes = text;
    const received = stream || type === 'swipe' ? type : type === 'continue' ? 'appendFinal' : 'normal';
    await emit('MESSAGE_RECEIVED', index, received);
    await emit('CHARACTER_MESSAGE_RENDERED', index, received);
    if (!stream) sync(msg);
    save();
    if (!stream) await emit('GENERATION_ENDED', chat.length);
    context.streamingProcessor = null;
    await flush();
    return msg;
}
async function turn(n, complete = 'yes', stage = '1') {
    const raw = await begin();
    const text = reply(n, complete, stage);
    assert.ok(raw.includes(text.split('goal:')[0]), raw);
    return finish(text);
}
async function atStep3() { await start(); await turn(1); await turn(2); }
async function branch() { await atStep3(); await turn(3); await select(); assert.equal(state().stage, '2a'); }
function position(stage, step, choices = 0, pending = false, done = false) {
    const s = state();
    assert.deepEqual([s.stage, s.step, s.hist.length, s.pending, s.done], [stage, step, choices, pending, done]);
    assert.deepEqual(saved.metadata[key], json(s));
    assert.equal(requests.length, 0);
    if (s.lastReply) assert.equal(chat[s.lastReply.index].extra[key].id, s.lastReply.id);
}

test('R01 regenerate injects the original step before receiving the reply', async () => {
    await atStep3();
    assert.match(prompt.value, /Suspect activity/);
    const raw = await begin('regenerate');
    assert.match(raw, /Environmental hazard/);
    assert.doesNotMatch(raw, /Suspect activity/);
    await finish(reply(2), 'regenerate');
    position('1', 3);
    assert.equal(state().lastReply.before.step, 2);
});

test('R02 overswipe ignores the old text and processes one new variant', async () => {
    await atStep3();
    const first = state().lastReply.id;
    assert.match(await begin('swipe'), /Environmental hazard/);
    assert.equal(state().lastReply.id, first);
    await finish(reply(2), 'swipe');
    position('1', 3);
    assert.notEqual(state().lastReply.id, first);
    assert.deepEqual(last().swipes, [reply(2), reply(2)]);
});

test('R03 incomplete and malformed replacements lose previous success', async () => {
    await atStep3();
    await begin('swipe');
    await finish(reply(2, 'no'), 'swipe', false);
    position('1', 2);
    assert.equal(state().beatSeen, true);
    assert.match(state().lastCheck, /ещё не выполнена/);
    await swipeTo(0);
    await begin('regenerate');
    await finish('Bad format', 'regenerate', false);
    position('1', 2);
    assert.match(state().warning, /nv_state/);
    assert.match(prompt.value, /Environmental hazard/);
});

test('R04 existing swipes restore their own results, including diagnostics', async () => {
    await atStep3();
    await begin('swipe'); await finish(reply(2, 'no'), 'swipe');
    for (let i = 0; i < 3; i++) {
        await swipeTo(0); position('1', 3);
        assert.equal(state().beatSeen, false);
        assert.match(prompt.value, /Suspect activity/);
        await swipeTo(1); position('1', 2);
        assert.equal(state().beatSeen, true);
        assert.match(prompt.value, /Environmental hazard/);
    }
});

test('R05 repeated regeneration with identical text never accumulates progress', async () => {
    await atStep3();
    const ids = new Set([state().lastReply.id]);
    for (let i = 0; i < 4; i++) {
        assert.match(await begin('regenerate'), /Environmental hazard/);
        await finish(reply(2), 'regenerate', i % 2 === 0);
        position('1', 3);
        ids.add(state().lastReply.id);
    }
    assert.equal(ids.size, 5);
});

test('R06 remove the last pair but keep the branch', async () => {
    await branch(); await turn(1, 'yes', '2a');
    position('2a', 2, 1);
    await remove(2);
    position('2a', 1, 1);
    const raw = await begin();
    assert.match(raw, /Perimeter lockdown/);
    assert.match(raw, /<past_choices>\n1: Evacuate/);
    assert.doesNotMatch(raw, /Suspect pursuit/);
    await finish(reply(1, 'yes', '2a'));
    position('2a', 2, 1);
});

test('R07 bulk deletion across the fork invalidates the dependent choice', async () => {
    await branch(); await turn(1, 'yes', '2a');
    await remove(chat.length - 3);
    position('1', 2);
    assert.equal(state().lastReply.index, 2);
    const raw = await begin();
    assert.match(raw, /Environmental hazard/);
    assert.doesNotMatch(raw, /past_choices|Perimeter lockdown/);
    await finish(reply(2));
    position('1', 3);
});

test('R08 deleting an unfinished turn and then just the user preserves earlier success', async () => {
    await start(); await turn(1);
    const original = json(state());
    await turn(2, 'no');
    await remove(1); position('1', 2);
    assert.deepEqual(json(state()), original);
    await remove(1); position('1', 2);
    assert.deepEqual(json(state()), original);
});

test('R09 choice survives removing all later answers and reloading', async () => {
    await branch();
    const anchor = state().lastReply.id;
    await turn(1, 'no', '2a'); await turn(1, 'yes', '2a');
    await remove(4);
    await load(saved);
    position('2a', 1, 1);
    assert.equal(state().lastReply.id, anchor);
    assert.equal(last().extra[key].actions[0].parent, anchor);
    assert.equal(last().extra[key].after.pending, true);
});

test('R10 duplicate reception, selection and deletion are idempotent', async () => {
    await atStep3();
    const s = json(state());
    await emit('MESSAGE_RECEIVED', 4, 'normal');
    await emit('MESSAGE_SWIPED', 4);
    assert.deepEqual(json(state()), s);
    await remove(2);
    const reverted = json(state());
    await emit('MESSAGE_DELETED', chat.length);
    assert.deepEqual(json(state()), reverted);
    position('1', 2);
});

test('R11 reload repairs a stale chat header after bulk deletion', async () => {
    await branch();
    const stale = json(saved.metadata);
    await remove(4);
    assert.equal(saved.metadata[key].stage, '1');
    await load({ chat: saved.chat, metadata: stale });
    position('1', 2);
    await load(saved);
    position('1', 2);
    assert.match(prompt.value, /Environmental hazard/);
});

test('R12 cancel regenerate: retain restored original or respect its actual deletion', async () => {
    await atStep3();
    const original = last();
    await begin('regenerate');
    chat.push(original);
    await emit('GENERATION_ENDED', chat.length);
    await emit('GENERATION_STOPPED');
    position('1', 3);
    assert.match(prompt.value, /Suspect activity/);
    await begin('regenerate');
    await emit('GENERATION_ENDED', chat.length);
    await emit('GENERATION_STOPPED');
    position('1', 2);
    assert.match(await begin('regenerate'), /Environmental hazard/);
    await finish(reply(2), 'regenerate');
    position('1', 3);
});

test('R13 async external review cannot mutate another chat sharing the array', async () => {
    await start(); await change('mode', 'external');
    const gate = Promise.withResolvers();
    reviewer = () => gate.promise;
    await turn(1);
    assert.equal(requests.length, 1);
    const a = saved;
    await start('B'); await turn(1); await turn(2);
    const b = json(saved);
    gate.resolve(review(true)); await flush();
    position('1', 3);
    assert.deepEqual(saved, b);
    await load(a);
    position('1', 1);
});

test('R14 external verdict belongs to one variant, even with identical text', async () => {
    await start(); await change('mode', 'external');
    await turn(1);
    assert.equal(state().step, 2);
    reviewer = () => review(false);
    await begin('swipe'); await finish(reply(1), 'swipe');
    assert.equal(state().step, 1);
    await swipeTo(0); assert.equal(state().step, 2);
    await swipeTo(1); assert.equal(state().step, 1);
    await load(saved);
    await emit('MESSAGE_RECEIVED', 2, 'swipe');
    await deleteSwipe(0);
    assert.equal(state().step, 1);
    assert.equal(requests.length, 2);
});

test('R15 normal is blocked at a pending fork but regenerate uses the original beat', async () => {
    await atStep3(); await turn(3);
    position('1', 3, 0, true);
    assert.equal(buttons().length, 2); // Defer by simply leaving the buttons untouched.
    await begin('normal', true);
    await remove(1); // ST already appended the user message
    position('1', 3, 0, true);
    const raw = await begin('regenerate');
    assert.match(raw, /Suspect activity/);
    assert.doesNotMatch(raw, /choice is pending/);
    await finish(reply(3, 'no'), 'regenerate');
    position('1', 3);
    assert.equal(node('chat').querySelectorAll('.nv2-choices').length, 0);
});

test('fork variant controls both the choice and its descendants', async () => {
    await atStep3(); await turn(3, 'no');
    await begin('swipe'); const fork = await finish(reply(3), 'swipe');
    await select();
    await turn(1, 'yes', '2a');
    await swipeTo(0, fork);
    position('1', 3);
    assert.doesNotMatch(prompt.value, /Evacuate/);
    await swipeTo(1, fork);
    position('2a', 2, 1);
    await remove(2);
    assert.match(await begin('swipe'), /Suspect activity/);
    await finish(reply(3, 'no'), 'swipe');
    position('1', 3);
    await swipeTo(1); position('2a', 1, 1);
    await deleteSwipe(1); position('1', 3);
});

test('bulk rollback over two choices and an ending', async () => {
    await branch(); await turn(1, 'yes', '2a'); await turn(2, 'yes', '2a');
    await select(); await turn(1, 'yes', 'end');
    position('end', 1, 2, false, true);
    assert.equal(prompt.value, '');
    assert.match(await begin('regenerate'), /ENDING BEAT/);
    await finish(reply(1, 'yes', 'end'), 'regenerate');
    position('end', 1, 2, false, true);
    await remove(6); position('2a', 1, 1);
    await remove(2); position('1', 3);
    await remove(4); position('1', 1);
    assert.equal(state().lastReply, null);
});

test('deleting a user reindexes replies, deleting a middle reply detaches descendants', async () => {
    await branch(); await turn(1, 'yes', '2a');
    const id = state().lastReply.id;
    await remove(1, 1);
    position('2a', 2, 1);
    assert.equal(state().lastReply.id, id);
    assert.equal(state().lastReply.index, 7);
    await remove(1, 3);
    position('1', 2);
    assert.match(await begin(), /Environmental hazard/);
    await finish(reply(2));
    position('1', 3);
});

test('deleting a swipe selects the survivor after renumbering, then deleting the entire reply', async () => {
    await atStep3();
    await begin('swipe'); await finish(reply(2, 'no'), 'swipe');
    const id = state().lastReply.id;
    await begin('swipe'); await finish(reply(2), 'swipe');
    await deleteSwipe(0);
    position('1', 2);
    assert.equal(state().lastReply.id, id);
    await swipeTo(1); position('1', 3);
    await remove(1);
    position('1', 2);
    assert.equal(state().lastReply.index, 2);
});

test('manual next, back, jump and preferences survive a reload and deletion', async () => {
    await start(); await change('mode', 'manual'); await change('depth', '2');
    await turn(1);
    assert.equal(prompt.depth, 2);
    position('1', 1);
    await click('next'); position('1', 2);
    await turn(2); await remove(2); position('1', 2);
    await click('back'); position('1', 1);
    node('nv2-stage').value = '2a';
    await click('go'); await load(saved);
    position('2a', 1);
    assert.doesNotMatch(prompt.value, /nv_check/);
    await turn(1, 'yes', '2a'); await click('next');
    position('2a', 2);
    await remove(4);
    position('1', 1);
    assert.equal(state().mode, 'manual');
    assert.equal(state().depth, 2);
});

test('a deferred choice becomes invalid when the stage-ending reply disappears', async () => {
    await atStep3(); await turn(3);
    const stale = buttons()[0];
    await load(saved);
    position('1', 3, 0, true);
    assert.equal(buttons()[0].disabled, false);
    await remove(2);
    assert.equal(node('chat').querySelectorAll('.nv2-choices').length, 0);
    stale.handlers.click(); await flush();
    position('1', 3);
});

test('an unfinished external review cannot update a deleted reply or block the next request', async () => {
    await start(); await change('mode', 'external');
    const gate = Promise.withResolvers();
    reviewer = () => gate.promise;
    const msg = await turn(1);
    await remove(1);
    reviewer = () => review(false);
    await begin('regenerate'); await finish(reply(1), 'regenerate');
    const s = json(saved);
    gate.resolve(review(true)); await flush();
    assert.deepEqual(saved, s);
    assert.equal(state().step, 1);
    assert.equal(msg.extra[key].review, undefined);
    assert.equal(requests.length, 2);
});

test('an inactive variant cannot receive a late external verdict', async () => {
    await start(); await change('mode', 'external'); await turn(1);
    const gate = Promise.withResolvers();
    reviewer = () => gate.promise;
    await begin('swipe'); await finish(reply(1), 'swipe');
    await swipeTo(0);
    gate.resolve(review(true)); await flush();
    assert.equal(state().step, 2);
    await swipeTo(1);
    assert.equal(state().step, 1);
    assert.equal(requests.length, 2);
});

test('stopped swipe without a new slot restores the active choice', async () => {
    await branch();
    assert.match(await begin('swipe'), /Suspect activity/);
    assert.equal(buttons().length, 0);
    await emit('GENERATION_ENDED', chat.length);
    await emit('GENERATION_STOPPED');
    last().swipe_id = 0; // ST endSwipe clamp
    assertChoice(last(), 0);
    assert.match(prompt.value, /Perimeter lockdown/);
    position('2a', 1, 1);
    await turn(1, 'yes', '2a');
    position('2a', 2, 1);
});

test('stream failure without MESSAGE_RECEIVED on swipe never repeats the copied audit', async () => {
    await atStep3();
    await begin('swipe');
    last().mes = 'Partial answer'; sync(last());
    context.streamingProcessor = { isStopped: true, abortController: { signal: { aborted: true } } };
    await emit('GENERATION_ENDED', chat.length);
    save();
    context.streamingProcessor = null;
    position('1', 2);
    await swipeTo(0); position('1', 3);
    await swipeTo(1); position('1', 2);
    assert.match(state().warning, /прервана/);
});

test('Stop can precede final streaming cleanup and a late MESSAGE_RECEIVED', async () => {
    await atStep3(); await begin('regenerate');
    chat.push({ extra: {}, mes: '...' }); sync(last());
    context.streamingProcessor = { isFinished: true, abortController: { signal: { aborted: true } } };
    await emit('GENERATION_ENDED', chat.length);
    await emit('GENERATION_STOPPED');
    last().mes = reply(2); sync(last());
    await emit('MESSAGE_RECEIVED', chat.length - 1, 'regenerate');
    save();
    context.streamingProcessor = null;
    await load(saved);
    position('1', 2);
    assert.match(state().warning, /прервана/);
    assert.match(await begin(), /Environmental hazard/);
    await finish(reply(2));
    position('1', 3);
});

test('invalid metadata suppresses injection without rewriting messages or resetting the plot', async () => {
    await atStep3();
    const corrupt = json(saved);
    delete corrupt.chat.at(-1).extra[key].after;
    delete corrupt.chat.at(-1).swipe_info[0].extra[key].after;
    await load(corrupt);
    assert.equal(state().step, 3);
    assert.equal(prompt.value, '');
    assert.deepEqual(chat, corrupt.chat);
    await begin('normal', true);
    assert.equal(prompt.value, '');
    assert.ok(warnings.some(w => w.includes('восстановить')));
});

// Produce the old persisted format, with no timeline or event IDs.
function legacy() {
    const story = collect(book.entries);
    const s = createState('test', story);
    const messages = [{ mes: 'Greeting' }];
    function add(n, stage) {
        messages.push({ is_user: true, mes: 'Go' });
        const text = reply(n, 'yes', stage);
        const before = snapshot(s);
        s.lastCheck = 'Самопроверка: цель выполнена (не независимая оценка)';
        advance(s, story);
        const after = snapshot(s);
        const index = messages.length;
        let h = 5381;
        for (let i = 0; i < text.length; i++) h = (h * 33 + text.charCodeAt(i)) | 0;
        const signature = `${index}|0|${h}`;
        s.lastReply = { before, after, signature, index };
        const msg = { mes: text, extra: { [key]: { before, after, signature, valid: true } } };
        sync(msg);
        messages.push(msg);
    }
    add(1); add(2); add(3); choose(s, story, 0); add(1, '2a');
    return { chat: messages, metadata: { [key]: s } };
}
test('verified 2.0.5 snapshots and an exact choice migrate without any replay requests', async () => {
    await start();
    const data = legacy();
    await load(data);
    position('2a', 2, 1);
    assert.deepEqual(chat.map(m => m.mes), data.chat.map(m => m.mes));
    await remove(2); position('2a', 1, 1);
    await load(saved);
    assert.match(prompt.value, /Perimeter lockdown/);
    await remove(4); position('1', 2);
});

test('ambiguous legacy history is preserved and blocks the next generation', async () => {
    await start();
    const data = legacy();
    data.chat.splice(-2);
    await load(data);
    assert.deepEqual(context.chatMetadata, data.metadata);
    assert.deepEqual(chat, data.chat);
    assert.equal(prompt.value, '');
    await begin('normal', true);
    assert.ok(warnings.some(w => w.includes('v2.0.5')));
    assert.equal(requests.length, 0);
});

test('duplicate deletion notification during regenerate does not cancel the in-flight answer', async () => {
    await atStep3();
    await begin('regenerate');
    await emit('MESSAGE_DELETED', chat.length);
    await finish(reply(2), 'regenerate');
    position('1', 3);
    assert.match(prompt.value, /Suspect activity/);
});

test('non-streaming external check runs once after ST finalizes swipe data', async () => {
    await start(); await change('mode', 'external');
    const slots = [];
    reviewer = () => {
        slots.push(last().swipes?.[last().swipe_id]);
        return review(true);
    };
    await begin(); await finish(reply(1), 'normal', false);
    await begin('swipe'); await finish(reply(1), 'swipe', false);
    await emit('GENERATION_ENDED', chat.length);
    await emit('MESSAGE_RECEIVED', chat.length - 1, 'swipe');
    assert.deepEqual(slots, [reply(1), reply(1)]);
    assert.equal(state().step, 2);
    assert.equal(requests.length, 2);
});

test('root manual jump survives deleting all story turns and loading the greeting', async () => {
    await start();
    node('nv2-stage').value = '2a';
    await click('go');
    await turn(1, 'yes', '2a');
    await remove(2);
    await load(saved);
    position('2a', 1);
    assert.equal(state().lastReply, null);
    assert.match(prompt.value, /Perimeter lockdown/);
});

test('failed swipe and regenerated fork can return to a pending choice without a reviewer', async () => {
    await atStep3(); await turn(3);
    assert.match(await begin('swipe'), /Suspect activity/);
    await finish('malformed', 'swipe');
    position('1', 3);
    await swipeTo(0); position('1', 3, 0, true);
    assert.equal(state().warning, '');
    await begin('regenerate'); await finish(reply(3), 'regenerate');
    position('1', 3, 0, true);
    await select(1); position('end', 1, 1);
});

test('unverified identical variant never inherits a paid verdict from cloned extra', async () => {
    await start(); await change('mode', 'external'); await turn(1);
    last().swipes.push(last().mes);
    last().swipe_info.push(json(last().swipe_info[0]));
    await swipeTo(1);
    await begin('normal', true);
    assert.equal(prompt.value, '');
    assert.equal(requests.length, 1);
});

test('a session restart ignores old replies even after deleting new ones', async () => {
    await branch();
    await click('start');
    await turn(1); await remove(2);
    await load(saved);
    position('1', 1);
    assert.equal(state().lastReply, null);
    assert.match(prompt.value, /<title>First/);
});

test('legacy choice without a later reply is verified against the current snapshot', async () => {
    await start();
    const data = legacy(), s = data.metadata[key];
    Object.assign(s, s.lastReply.before);
    data.chat.splice(-2);
    const { before, after, signature } = data.chat.at(-1).extra[key];
    s.lastReply = { before, after, signature, index: data.chat.length - 1 };
    await load(data);
    position('2a', 1, 1);
    await load(saved);
    assert.match(prompt.value, /Perimeter lockdown/);
    await remove(2);
    position('1', 3);
});

function assertChoice(msg, selected = null, labels = ['Evacuate', 'Leave']) {
    const el = row(msg);
    assert.equal(el.querySelectorAll('.nv2-choices').length, 1);
    const block = el.querySelector('.nv2-choices');
    assert.equal(el.querySelector('.mes_text').nextElementSibling, block);
    assert.deepEqual(buttons(msg).map(b => b.textContent), labels);
    buttons(msg).forEach((button, i) => {
        assert.equal(button.disabled, selected !== null);
        assert.equal(button.getAttribute('aria-pressed'), String(i === selected));
    });
}
async function edit(msg, text, updatedOnly = false) {
    const index = chat.indexOf(msg);
    msg.mes = msg.swipes[msg.swipe_id] = text;
    if (!updatedOnly) await emit('MESSAGE_EDITED', String(index));
    row(msg).querySelector('.mes_text').textContent = text;
    await emit('MESSAGE_UPDATED', index);
    save();
}

test('inline choice is a sibling of the formatted story with the lorebook question and no modal controls', async () => {
    await atStep3();
    assert.equal(buttons().length, 0);
    const msg = await turn(3);
    const text = row(msg).querySelector('.mes_text');
    text.textContent = 'Story text.'; // ST formatted display, after display-only masking
    await emit('CHARACTER_MESSAGE_RENDERED', chat.indexOf(msg), 'normal');
    assertChoice(msg);
    assert.equal(row(msg).querySelector('.nv2-question').textContent, 'What next?');
    assert.equal(text.querySelector('.nv2-choices'), null);
    assert.equal(text.textContent, 'Story text.');
    assert.equal(msg.mes, reply(3));
    assert.deepEqual(msg.swipes, [reply(3)]);
    assert.doesNotMatch(node('extensions_settings2').html, /nv2-choice|nv2-fab|Позже/);
    assert.equal(document.body.children.length, 0);
});

test('double click and a stale alternative cannot change a choice or append buttons to chat text', async () => {
    await atStep3(); const msg = await turn(3);
    const [yes, other] = buttons(msg);
    yes.handlers.click();
    yes.handlers.click();
    other.handlers.click();
    await flush();
    assertChoice(msg, 0);
    position('2a', 1, 1);
    assert.equal(msg.extra[key].actions.length, 1);
    assert.equal(msg.mes, reply(3));
    assert.deepEqual(msg.swipes, [reply(3)]);
    const raw = await begin();
    assert.match(raw, /<past_choices>\n1: Evacuate/); // existing narrative memory
    assert.doesNotMatch(raw, /What next\?|Leave|nv2-|<button/);
    await finish(reply(1, 'yes', '2a'));
    assertChoice(msg, 0);
});

test('two completed swipes remember independent choices and an unfinished swipe has no block', async () => {
    await branch();
    assertChoice(last(), 0);
    await begin('swipe');
    assert.equal(buttons().length, 0);
    await finish(reply(3), 'swipe');
    assertChoice(last());
    await select(1);
    assertChoice(last(), 1);
    await begin('swipe'); await finish(reply(3, 'no'), 'swipe', false);
    assert.equal(buttons().length, 0);
    await swipeTo(0); assertChoice(last(), 0);
    await swipeTo(1); assertChoice(last(), 1);
    await deleteSwipe(1); assert.equal(buttons().length, 0);
    await swipeTo(0); assertChoice(last(), 0);
    position('2a', 1, 1);
});

test('regeneration and deletion remove the old block and leave detached buttons inert', async () => {
    await atStep3();
    const fork = await turn(3);
    const old = buttons(fork)[0];
    await begin('regenerate');
    await finish(reply(3), 'regenerate', false);
    assert.equal(old.isConnected, false);
    assertChoice(last());
    old.handlers.click(); await flush();
    position('1', 3, 0, true);
    await select();
    await remove(1);
    assert.equal(node('chat').querySelectorAll('.nv2-choices').length, 0);
    position('1', 3);
});

test('repeated rendering, history pagination and whole-row replacement mount exactly one choice', async () => {
    await branch();
    const msg = last();
    for (let i = 0; i < 3; i++) {
        await emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1);
        await emit('MORE_MESSAGES_LOADED');
        await emit('MESSAGE_UPDATED', chat.length - 1);
        assertChoice(msg, 0);
    }
    messages.delete(msg);
    displayChat();
    assert.equal(buttons().length, 0);
    observeChat([{ addedNodes: [row(msg)] }]);
    assertChoice(msg, 0);
});

test('a chat switch and reload restore both historical and pending choices', async () => {
    await branch(); await turn(1, 'yes', '2a'); await turn(2, 'yes', '2a');
    const data = json(saved);
    const stale = buttons()[0];
    await start('B');
    assert.equal(node('chat').querySelectorAll('.nv2-choices').length, 0);
    await load(data);
    assertChoice(chat[6], 0);
    assertChoice(last(), null, ['Finish']);
    stale.handlers.click(); await flush();
    position('2a', 2, 1, true);
    await select();
    await load(saved);
    assertChoice(chat[6], 0);
    assertChoice(last(), 0, ['Finish']);
    position('end', 1, 2);
});

test('editing complete immediately clears a stale choice and injection, exact undo restores both', async () => {
    await branch();
    const msg = last();
    const count = warnings.length;
    await edit(msg, reply(3, 'no'));
    assert.equal(warnings.length, count + 1);
    assert.match(node('nv2-status').textContent, /ответа №7/);
    assert.doesNotMatch(node('nv2-status').textContent, /Perimeter lockdown/);
    assert.equal(buttons().length, 0);
    assert.equal(prompt.value, '');
    assert.equal(msg.mes, reply(3, 'no'));
    await begin('normal', true);
    await remove(1);
    await edit(msg, reply(3));
    assertChoice(msg, 0);
    assert.match(prompt.value, /Perimeter lockdown/);
    position('2a', 1, 1);
});

test('removing technical markup freezes the panel without an external recheck, including UPDATED alone', async () => {
    await atStep3(); await change('mode', 'external');
    const fork = await turn(3);
    assertChoice(fork);
    assert.equal(requests.length, 1);
    await edit(fork, 'Story text.', true);
    assert.match(node('nv2-status').textContent, /Генерация приостановлена/);
    assert.equal(prompt.value, '');
    assert.equal(buttons().length, 0);
    await begin('normal', true);
    assert.equal(requests.length, 1);
});

test('editing a later turn keeps earlier verified decisions visible and read-only', async () => {
    await branch();
    const fork = last();
    const next = await turn(1, 'yes', '2a');
    await edit(next, 'Changed');
    assertChoice(fork, 0);
    assert.equal(prompt.value, '');
    await load(saved);
    assertChoice(chat[6], 0);
    await remove(2);
    position('2a', 1, 1);
});

test('manual stage completion and Back repaint the same message', async () => {
    await atStep3(); await change('mode', 'manual');
    await turn(3);
    assert.equal(buttons().length, 0);
    await click('next'); assertChoice(last());
    await select(); assertChoice(last(), 0);
    await click('back'); assertChoice(last());
    await select(1); assertChoice(last(), 1);
    position('end', 1, 1);
});

test('editing a reply while the external reviewer is running rejects the late result', async () => {
    await atStep3(); await change('mode', 'external');
    const gate = Promise.withResolvers();
    reviewer = () => gate.promise;
    const msg = await turn(3);
    await edit(msg, 'Edited');
    gate.resolve(review(true)); await flush();
    assert.equal(requests.length, 1);
    assert.equal(state().pending, false);
    assert.equal(buttons().length, 0);
    assert.equal(prompt.value, '');
    assert.match(node('nv2-status').textContent, /Генерация приостановлена/);
});

test('ST auto-save invalidates once during typing, skips drafts and accepts exact undo', async () => {
    await branch();
    const msg = last();
    const field = { id: 'curEditTextarea', closest: () => row(msg), value: 'Unsaved' };
    const input = () => windowEvents.get('input')({ target: field });
    await input();
    assertChoice(msg, 0);
    const count = warnings.length;
    context.powerUserSettings = { auto_save_msg_edits: true };
    try {
        for (const text of ['Changed', 'Changed again']) {
            msg.mes = msg.swipes[0] = text;
            await input();
            assert.equal(buttons(msg).length, 0);
            assert.equal(prompt.value, '');
            assert.match(node('nv2-status').textContent, /Генерация приостановлена/);
        }
        await edit(msg, msg.mes);
        assert.equal(warnings.length, count + 1);
        msg.mes = msg.swipes[0] = reply(3);
        await input();
        assertChoice(msg, 0);
        assert.match(prompt.value, /Perimeter lockdown/);
        assert.equal(requests.length, 0);
    } finally { delete context.powerUserSettings; }
});

test('editing a checked prefix during generation invalidates it before the new reply arrives', async () => {
    await branch();
    const fork = last();
    await begin();
    await edit(fork, 'Changed');
    assert.equal(buttons(fork).length, 0);
    assert.equal(prompt.value, '');
    assert.match(node('nv2-status').textContent, /Генерация приостановлена/);
    await finish(reply(1, 'yes', '2a'));
    assert.equal(prompt.value, '');
    assert.equal(state().lastReply.id, fork.extra[key].id);
    assert.equal(requests.length, 0);
});

test('editing an invalid reply removes its stale per-message diagnostic until the text is restored', async () => {
    await start(); await begin();
    const msg = await finish('Bad format');
    assert.ok(row(msg).querySelector('.nv2-notice'));
    await edit(msg, reply(1));
    assert.equal(row(msg).querySelector('.nv2-notice'), null);
    assert.match(node('nv2-status').textContent, /Генерация приостановлена/);
    await edit(msg, 'Bad format');
    assert.ok(row(msg).querySelector('.nv2-notice'));
});

test('panel uses neutral labels and the active lorebook titles without decorative emoji', async () => {
    await start();
    assert.match(node('nv2-status').textContent, /^Стадия 1\nШаг 1\/3 — First/);
    await branch();
    assert.match(node('nv2-status').textContent, /^Стадия 2a\nШаг 1\/2 — Perimeter lockdown/);
    assert.doesNotMatch(node('extensions_settings2').html + node('nv2-status').textContent, /\p{Extended_Pictographic}/u);
});

for (const [length, width] of [[1, 1], [14, 6]]) {
    test(`independent book with a non-numeric starting ID (forks=${length}, options per fork=${width})`, async t => {
        const name = `book-${length}`;
        const stages = Array.from({ length }, (_, n) => {
            const options = Array.from({ length: width }, (_, i) =>
                `<option to="${i === width - 1 && n + 1 < length ? 'part' + (n + 1) : 'finish'}">Option ${i}</option>`);
            return `<stage id="part${n}"><name>Chapter ${n}</name><beat title="Turn">Act</beat>
                <choice><question>Route ${n}?</question>${options.join('')}</choice></stage>`;
        });
        stages.push('<stage id="finish"><end/><outcome>Closed</outcome></stage>');
        const original = context.loadWorldInfo;
        t.after(() => { context.loadWorldInfo = original; });
        context.loadWorldInfo = async requested => {
            assert.equal(requested, name);
            return { entries: stages.map(content => ({ content })) };
        };
        requests.length = 0;
        await load({ chat: [{ name: 'Character ' + length, mes: 'Welcome', extra: {} }], metadata: {} }, name);
        node('nv2-book').value = name;
        await click('start');
        for (let n = 0; n < length; n++) {
            const raw = await begin();
            assert.ok(raw.includes(`stage: part${n}\nbeat: 1/1`));
            assert.doesNotMatch(raw, /Perimeter lockdown|Environmental hazard/);
            await finish(reply(1, 'yes', 'part' + n, 1));
            assert.equal(buttons().length, width);
            assert.equal(row().querySelector('.nv2-question').textContent, `Route ${n}?`);
            await select(width - 1);
        }
        await load(saved, name);
        position('finish', 1, length);
        assert.equal(node('chat').querySelectorAll('.nv2-fork').length, length);
        assert.ok(node('chat').querySelectorAll('.nv2-option').every(button => button.disabled));
        await begin();
        await finish(reply(1, 'yes', 'finish', 1));
        position('finish', 1, length, false, true);
    });
}
