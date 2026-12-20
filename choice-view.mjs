import { stageFor } from './engine.mjs';
import { readAudit } from './history.mjs';

// The state has already been reconciled. Follow its accepted event IDs back
// through the active variants. A detached branch can still have intact audits.
function choiceRows(state, story, chat) {
    const chain = [];
    let expected = state.lastReply?.id;
    for (let i = state.lastReply?.index; i >= 0; i--) {
        const msg = chat[i];
        if (!msg || msg.is_user || msg.is_system) continue;
        const audit = readAudit(msg);
        if (!audit || (audit.id !== expected && audit.actions?.at(-1)?.id !== expected)) continue;
        chain.push({ msg, event: audit });
        expected = audit.parent;
    }
    // A manual jump before the first turn can open a choice on the greeting.
    if (state.timeline.actions.length) {
        const first = chain.length ? chat.indexOf(chain.at(-1).msg) : chat.length;
        const msg = chat.slice(0, first).findLast(m => !m.is_user && !m.is_system);
        chain.push({ msg, event: state.timeline });
    }

    const choices = [];
    for (const { msg, event } of chain.reverse()) {
        let before = event.after ?? event.initial;
        for (const action of event.actions) {
            if (action.kind === 'choice') {
                choices.push({ msg, choice: stageFor(before, story).choice, selected: action.value });
            }
            // A manual Back can explicitly undo a decision.
            if (action.after.hist.length < before.hist.length) choices.pop();
            before = action.after;
        }
    }
    if (state.pending && chain.length) {
        const { msg, event } = chain.at(-1);
        choices.push({ msg, choice: stageFor(state, story).choice, head: event.actions.at(-1)?.id ?? event.id });
    }
    const rows = new Map();
    for (const { msg, ...item } of choices) {
        if (!msg) continue;
        if (!rows.has(msg)) rows.set(msg, { auditId: readAudit(msg)?.id, text: msg.mes, items: [] });
        rows.get(msg).items.push(item);
    }
    return rows;
}

function buildChoices(row, select) {
    const block = document.createElement('div');
    block.className = 'nv2-choices';
    for (const { choice, selected, head } of row.items) {
        const group = document.createElement('div');
        group.className = 'nv2-fork';
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', choice.question);
        const title = document.createElement('div');
        title.className = 'nv2-question';
        title.textContent = choice.question;
        group.append(title);
        choice.options.forEach((option, i) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'nv2-option';
            button.textContent = option.label;
            button.disabled = !head;
            button.setAttribute('aria-pressed', String(selected === i));
            if (head) button.addEventListener('click', () => {
                if (button.isConnected && !button.disabled) select(head, i, option.label);
            });
            group.append(button);
        });
        block.append(group);
    }
    return block;
}

export function createChoiceView(getChat) {
    let rows = new Map(), select;
    const mounted = new WeakMap();

    function paint(node) {
        if (node.parentNode !== document.getElementById('chat')) return;
        const msg = getChat()[Number(node.getAttribute('mesid'))];
        const row = rows.get(msg);
        const text = node.querySelector(':scope > .mes_block > .mes_text');
        const existing = node.querySelectorAll(':scope > .mes_block > .nv2-choices');
        const visible = row && text && row.text === msg.mes && row.auditId === readAudit(msg)?.id;
        if (visible && existing.length === 1 && mounted.get(existing[0]) === row && text.nextElementSibling === existing[0]) return;
        for (const old of existing) old.remove();
        if (!visible) return;

        const block = buildChoices(row, select);
        mounted.set(block, row);
        // Keep all UI outside ST's formatted/edited .mes_text and chat data.
        text.after(block);
    }

    function repaint() {
        document.querySelectorAll('#chat .mes[mesid]').forEach(paint);
    }

    function observe() {
        const chat = document.getElementById('chat');
        if (!chat) return;
        // redisplayChat can replace whole message nodes without a render event.
        // Ignore streaming text changes and our own inserted blocks.
        const observer = new MutationObserver(records => {
            for (const record of records) {
                for (const el of record.addedNodes) {
                    if (el.matches?.('.mes[mesid]')) paint(el);
                    else if (el.matches?.('.mes_block, .mes_text')) {
                        const node = el.closest('.mes[mesid]');
                        if (node) paint(node);
                    }
                }
            }
        });
        observer.observe(chat, { childList: true, subtree: true });
    }

    return {
        observe, repaint,
        show(state, story, onSelect, chat = getChat()) {
            rows = choiceRows(state, story, chat);
            select = onSelect;
            repaint();
        },
        hide(msg) {
            rows.delete(msg);
            repaint();
        },
        clear() {
            rows.clear();
            select = null;
            repaint();
        },
    };
}
