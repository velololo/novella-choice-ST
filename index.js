/* Новелла с выбором v2.0.6: Story State Synchronization Hotfix.
 * Technical tags stay in the original messages and swipes.
 */
import {
    collect, createState, stageFor, snapshot, advance, injection,
    parseGeneratedReply, headerMatches, judgePrompt, judgeResult,
} from './engine.mjs';
import {
    MOD, startSession, migrate, project, reconcile, recordAction, recordReply, readAudit, writeAudit, finalizeInterrupted,
} from './history.mjs';

const ctx = () => SillyTavern.getContext();
let worldModule, sharedModule, choiceOpen = false;
const bookCache = new Map();
let epoch = 0, generation = null, regeneration = null, reviewJob = null;
let stoppedReply = null;
const $id = id => document.getElementById(id);
function notify(message, kind = 'info') {
    if (window.toastr?.[kind]) window.toastr[kind](message, '🔀 Новелла');
    else console.log('[Новелла]', message);
}
async function shared() {
    if (!sharedModule) sharedModule = import('../../shared.js');
    return sharedModule;
}
async function world() {
    if (!worldModule) worldModule = import('../../../world-info.js').catch(() => ({}));
    return worldModule;
}
async function worldNames() {
    const w = await world();
    return (w.world_names || ctx().world_names || []).slice();
}
async function loadBook(name) {
    if (bookCache.has(name)) return bookCache.get(name);
    const w = await world(), c = ctx();
    const loader = w.loadWorldInfo || c.loadWorldInfo;
    if (typeof loader !== 'function') throw new Error('SillyTavern не предоставила API чтения лорбуков');
    const data = await loader(name);
    if (!data?.entries) throw new Error(`Лорбук «${name}» не найден`);
    const normalized = Object.values(data.entries).map(e => ({
        name: e.comment || '', keys: e.key || [], content: e.content || '',
        enabled: !e.disable,
    }));
    bookCache.set(name, normalized);
    return normalized;
}
async function storyFor(state) {
    const S = collect(await loadBook(state.src.name));
    if (!S.order.length) throw new Error('Нет стадий <stage id="1"> или <stage_1>');
    return S;
}
function stateOf() {
    const c = ctx(), state = c.chatMetadata?.[MOD];
    if (!state?.src?.name) return null;
    // Earlier builds called the costly mode 'auto'; migration never silently charges for checks.
    if (state.mode === 'auto') state.mode = 'self';
    if (!['self', 'external', 'manual'].includes(state.mode)) state.mode = 'self';
    if (typeof state.reviewProfile !== 'string') state.reviewProfile = '';
    if (state.depth !== 0 && state.depth !== 2) state.depth = 0;
    return state;
}

// ST reuses the chat array across chats (splice). Check the session object,
// chat ID and load epoch too, including a reload of the same chat.
function scope() {
    const { chat, chatId } = ctx();
    return { chat, chatId, epoch, state: stateOf() };
}
function current(ref) {
    const c = ctx();
    return ref && ref.epoch === epoch && ref.chat === c.chat && ref.chatId === c.chatId
        && ref.state === (c.chatMetadata?.[MOD] ?? null);
}
function saveState(state) {
    const c = ctx();
    if (c.chatMetadata?.[MOD] === state) return c.saveMetadata();
}
function injectCurrent(state, S) {
    const c = ctx();
    c.setExtensionPrompt(MOD, state && S ? injection(state, S) : '',
        c.extension_prompt_types?.IN_CHAT ?? 1, state?.depth ?? 0, false, c.extension_prompt_roles?.SYSTEM ?? 0);
}
function commit(state, S, persist = true) {
    if (ctx().chatMetadata?.[MOD] !== state) return;
    if (!state.pending || modalHead !== activeHead(state)) closeChoice();
    injectCurrent(state, S);
    render(state, S);
    if (persist) return saveState(state);
}
function reportError(error) {
    closeChoice();
    injectCurrent(null, null);
    render(null, null, error.message);
    notify(error.message, 'warning');
}
function inactive(abort) {
    if (ctx().chatMetadata?.[MOD] != null) {
        abort?.(true);
        reportError(new Error('В метаданных нет названия сюжетного лорбука. Восстанови резервную копию чата.'));
        return;
    }
    injectCurrent(null, null);
    render(null, null);
}
// Technical tags stay in msg.mes and msg.swipes. Regex (display-only / prompt-only)
// filters them ephemerally; the engine only reads their metadata.
function updateRenderedNotice(index) {
    const msg = (ctx().chat || [])[index];
    if (!msg || msg.is_user || msg.is_system) return;
    const audit = readAudit(msg);
    const messageNode = document.querySelector(`#chat .mes[mesid="${index}"]`);
    const textNode = messageNode?.querySelector('.mes_text');
    if (!textNode) return; // ST will notify us again when the message is rendered.
    let notice = messageNode.querySelector('.nv2-notice');
    if (!audit?.warning) { notice?.remove(); return; }
    if (!notice) {
        notice = document.createElement('details');
        notice.className = 'nv2-notice';
        const summary = document.createElement('summary');
        summary.textContent = '⚠️ Новелла: проверь соответствие текущему шагу';
        const explanation = document.createElement('div');
        explanation.className = 'nv2-notice-reason';
        notice.append(summary, explanation);
        textNode.parentNode?.insertBefore(notice, textNode);
    }
    notice.querySelector('.nv2-notice-reason').textContent = audit.warning;
}
function recentMessages(index) {
    // Three previous turns + the separately transmitted current response = four.
    const chat = (ctx().chat || []).slice(0, index).filter(m => m && !m.is_system).slice(-3);
    // Do not send redundant nv_state/nv_check tokens to an optional paid reviewer.
    return chat.map(m => ({
        role: m.is_user ? 'Игрок' : 'Персонаж',
        text: m.is_user ? String(m.mes || '') : parseGeneratedReply(m.mes).cleanText,
    }));
}

async function rawAudit(prompt, profileId, job) {
    if (profileId) {
        // A saved Connection Manager profile supplies provider, model, endpoint and key.
        // The active writing model/preset is NOT switched globally.
        const { ConnectionManagerRequestService: svc } = await shared();
        if (!validReview(job)) return;
        const messages = [{ role: 'system', content: 'You are a strict plot continuity auditor. Return only JSON.' },
            { role: 'user', content: prompt }];
        const profile = svc.getProfile(profileId);
        const kind = svc.validateProfile(profile).selected;
        const request = kind === 'textgenerationwebui' ? svc.constructPrompt(messages, profileId) : messages;
        const result = await svc.sendRequest(profileId, request, 320,
            { stream: false, extractData: true, includePreset: false });
        return String(result?.content ?? '');
    }
    const generate = ctx().generateRaw;
    if (typeof generate !== 'function') throw new Error('generateRaw не поддерживается SillyTavern');
    return String(await generate({
        systemPrompt: 'You are a strict plot continuity auditor. Return only JSON.',
        prompt, responseLength: 320,
    }) || '');
}

function validReview(job) {
    if (reviewJob !== job || !current(job)) return false;
    const { msg, chat, index, sid, text, audit, state, story } = job;
    if (chat[index] !== msg || (msg.swipe_id ?? 0) !== sid || msg.mes !== text || readAudit(msg)?.id !== audit.id) return false;
    return project(state, story, chat).head === audit.id;
}

function discardStaleReview() {
    if (!reviewJob) return;
    try {
        if (!validReview(reviewJob)) reviewJob = null;
    } catch (error) {
        reviewJob = null;
        reportError(error);
    }
}

async function checkExternally(job) {
    if (job.started) return;
    job.started = true;
    const { story: S, msg, audit, index, prompt, draft } = job;
    try {
        if (!validReview(job)) return;
        let review, failure;
        try {
            review = judgeResult(await rawAudit(prompt, draft.reviewProfile, job));
        } catch (error) {
            failure = error;
        }
        if (!validReview(job)) return;
        draft.warning = '';
        if (failure) {
            draft.warning = 'Внешняя проверка недоступна: ' + (failure?.cause?.message || failure.message || failure) + '. Пост сохранён.';
            draft.lastCheck = 'Ошибка API проверяющего';
        } else {
            audit.review = review;
            draft.lastCheck = review.reason || 'Результат проверки';
            if (!review.valid) {
                draft.warning = 'Проверяющий не вернул корректный JSON. Пост сохранён, шаг заморожен.';
            } else if (review.overrun) {
                draft.warning = 'Проверяющий обнаружил возможное нарушение границы шага.'
                    + (review.evidence ? ' Фрагмент: «' + review.evidence.slice(0, 160) + '»' : '');
            } else if (!review.aligned) {
                draft.warning = 'Проверяющий сомневается в соответствии текущей сцене. Пост сохранён; переход вручную.';
            } else if (review.complete) {
                advance(draft, S);
            }
        }
        audit.warning = draft.warning;
        audit.after = snapshot(draft);
        writeAudit(msg, audit);
        reconcile(job.state, S, job.chat);
        reviewJob = null;
        updateRenderedNotice(index);
        if (draft.warning) notify(draft.warning, 'warning');
        if (draft.pending) void openChoice();
        await commit(job.state, S);
    } catch (error) {
        if (current(job)) reportError(error);
    } finally {
        if (reviewJob === job) reviewJob = null;
    }
}

function processReply(request, msg, interrupted) {
    const { story: S, cursor, index, chat } = request;
    // Never mutate live state during a check. Use exactly the projected input
    // used by the interceptor, also for invalid or incomplete replacements.
    const state = { ...request.state, ...structuredClone(cursor.snap) };
    const parsed = parseGeneratedReply(msg.mes);
    const audit = { valid: parsed.valid };
    let prompt;
    if (interrupted) {
        state.warning = 'Генерация прервана. Переход не засчитан.';
        state.lastCheck = 'Нет завершённого ответа';
        audit.interrupted = true;
    } else if (!state.done) {
        const headerOK = headerMatches(parsed, state, S);
        // The raw message includes technical tags; they are not artistic prose.
        const proseOK = !!parsed.cleanText?.trim();
        state.beatSeen = proseOK;
        audit.header = parsed.header;
        audit.selfCheck = parsed.check;
        audit.expected = { stage: state.stage, step: state.step };
        state.warning = '';
        if (!proseOK) {
            state.warning = 'Пустой художественный ответ. Состояние шага не менялось.';
            state.lastCheck = 'Нет художественного текста';
        } else if (!headerOK) {
            state.warning = parsed.valid
                ? 'Номер стадии/шага в <nv_state> не совпадает с текущим. Текст сохранён, переход заморожен.'
                : `${parsed.reason}. Текст сохранён, переход заморожен.`;
            state.lastCheck = 'Ошибка разметки (не доказательство нарушения сюжета)';
        } else if (stageFor(state, S)?.ending) {
            state.lastCheck = 'Финал показан';
            advance(state, S);
        } else if (!state.pending && !state.done) {
            if (state.mode === 'self') {
                const check = parsed.check;
                if (!check.valid) {
                    state.warning = `${check.reason}. Текст сохранён, шаг не переключён.`;
                    state.lastCheck = 'Самопроверка не получена';
                } else if (check.overrun) {
                    state.warning = 'Модель сама отметила возможный выход за границы шага. Проверь пост вручную.';
                    state.lastCheck = 'Самопроверка: возможное нарушение';
                } else if (check.complete) {
                    state.lastCheck = 'Самопроверка: цель выполнена (не независимая оценка)';
                    advance(state, S);
                } else {
                    state.lastCheck = 'Самопроверка: цель ещё не выполнена';
                }
            } else if (state.mode === 'external') {
                prompt = judgePrompt(state, S, parsed.cleanText, parsed.header, recentMessages(index));
                // A reload or switch during the request must never bill a second check.
                state.lastCheck = 'Нет результата внешней проверки. Автопереход приостановлен.';
            } else {
                state.lastCheck = 'Ручной режим: жду кнопку «Шаг выполнен»';
            }
        }
    }
    const saved = recordReply(request.state, msg, cursor, { ...audit, after: snapshot(state), warning: state.warning });
    reconcile(request.state, S, chat);
    // ST saves the chat after MESSAGE_RECEIVED and completes swipe_info there.
    // Saving inside non-streaming saveReply would persist a half-filled swipe.
    commit(request.state, S, false);
    updateRenderedNotice(index);
    if (prompt) {
        reviewJob = { ...request, msg, sid: msg.swipe_id ?? 0, text: msg.mes, audit: saved, prompt, draft: state };
        // For non-streaming ST must finish saveReply before a second request.
        // Streaming can emit GENERATION_ENDED before delivering the reply.
        if (request.ended) void checkExternally(reviewJob);
    } else {
        if (state.warning) notify(state.warning, 'warning');
        if (state.pending) void openChoice();
    }
}

function responseFor(request) {
    const { chat, index, target, sid, previous, old } = request;
    const msg = chat[index];
    if (!msg || msg.is_user || msg.is_system || chat.length !== index + 1 || chat[index - 1] !== previous) return null;
    if (old && (old === msg || (readAudit(old)?.id && readAudit(old).id === readAudit(msg)?.id))) return null;
    if (target && (target !== msg || msg.swipe_id !== sid)) return null;
    // ST emits MESSAGE_SWIPED with the *old* text and an out-of-range new ID.
    if (request.type === 'swipe' && sid >= msg.swipes.length) return null;
    return msg;
}

function onMessageReceived(index, type) {
    if (/quiet|impersonate|extension|first_message/i.test(type)) return;
    // Stop can precede onFinishStreaming's final text cleanup. Update only
    // the interrupted variant's fingerprint, never run a second transition.
    const stopped = stoppedReply;
    if (current(stopped) && index === stopped.index && stopped.msg === stopped.chat[index]
        && stopped.sid === stopped.msg.swipe_id) {
        stoppedReply = null;
        try {
            finalizeInterrupted(stopped.msg, stopped.id);
            reconcile(stopped.state, stopped.story, stopped.chat);
            commit(stopped.state, stopped.story, false);
        } catch (error) { reportError(error); }
        return;
    }
    const request = generation;
    if (!current(request) || index !== request.index) return;
    const msg = responseFor(request);
    if (!msg) return;
    generation = null; // consume once, before any asynchronous work
    try {
        const prefix = project(request.state, request.story, request.chat, index);
        if (prefix.head !== request.cursor.head) throw new Error('История изменилась во время генерации. Переход не засчитан.');
        const stream = ctx().streamingProcessor;
        const aborted = stream !== request.previousStream && (stream?.isStopped || stream?.abortController?.signal.aborted);
        processReply(request, msg, request.interrupted || aborted);
    } catch (error) { reportError(error); }
}

function status(state, S) {
    if (!state) return 'Не запущено. Выбери сюжетный лорбук и нажми «Запустить».\n\nНе подключай этот же лорбук как обычный активный World Info: иначе SillyTavern может показать модели будущие стадии.';
    const st = S && stageFor(state, S);
    if (!st) return `Не найдена стадия ${state.stage}`;
    const lines = [`🎪 ${st.id} — ${st.name}`];
    if (state.done) lines.push('🏁 Завершено');
    else if (state.pending) lines.push('🔀 Ожидается нажатие кнопки выбора');
    else if (st.ending) lines.push('🏁 Следующий ответ: финал');
    else lines.push(`🔪 ${state.step}/${st.steps.length} — ${st.steps[state.step - 1]?.title || '?'}`);
    if (state.warning) lines.push('', state.warning);
    if (state.lastCheck) lines.push('', 'Проверка: ' + state.lastCheck);
    if (S.warnings.length) lines.push('', '⚠️ Лорбук: ' + S.warnings.slice(0, 3).join('; '));
    return lines.join('\n');
}
function render(state, S, error = '') {
    const st = $id('nv2-status');
    if (!st) return;
    st.textContent = error || status(state, S);
    const q = $id('nv2-choice');
    if (q) q.hidden = !state?.pending;
    const fab = $id('nv2-fab');
    if (fab) fab.hidden = !state?.pending || choiceOpen;
    const mode = $id('nv2-mode');
    if (mode) mode.value = state?.mode || 'self';
    const reviewer = $id('nv2-review-profile');
    if (reviewer) reviewer.value = state?.reviewProfile || '';
    const reviewBlock = $id('nv2-review-options');
    if (reviewBlock) reviewBlock.hidden = state?.mode !== 'external';
    const depth = $id('nv2-depth');
    if (depth) depth.value = String(state?.depth ?? 0);
    if (S) fillStages(S);
}

async function refreshUI() {
    const ref = scope();
    const { state, chat } = ref;
    if (!state) return inactive();
    try {
        const S = await storyFor(state);
        if (!current(ref) || generation) return;
        const migrated = migrate(state, S, chat);
        const { changed } = reconcile(state, S, chat);
        await commit(state, S, migrated || changed);
    } catch (error) {
        if (current(ref)) reportError(error);
    }
}
async function fillProfiles() {
    const select = $id('nv2-review-profile');
    if (!select) return;
    const ref = scope();
    const selected = stateOf()?.reviewProfile || select.value || '';
    const options = [new Option('Текущая модель (без отдельного профиля)', '')];
    try {
        const { ConnectionManagerRequestService: service } = await shared();
        for (const p of service.getSupportedProfiles()) {
            options.push(new Option(`${p.name || p.id} · ${p.model || 'модель по умолчанию'}`, p.id));
        }
    } catch (error) {
        console.warn('[Новелла] Профили Connection Manager недоступны', error);
    }
    if (!current(ref)) return;
    select.replaceChildren(...options);
    if (options.some(o => o.value === selected)) select.value = selected;
    else if (selected) {
        select.add(new Option('⚠️ Профиль недоступен: ' + selected, selected));
        select.value = selected;
    }
}
async function fillBooks() {
    const select = $id('nv2-book'); if (!select) return;
    const names = await worldNames();
    const selected = stateOf()?.src.name || select.value;
    select.replaceChildren(...names.map(n => {
        const opt = new Option(n, n); opt.selected = n === selected; return opt;
    }));
}
function fillStages(S) {
    const select = $id('nv2-stage'); if (!select) return;
    const previous = select.value;
    const options = S.order.map(k => new Option(`${S.stages[k].id} · ${S.stages[k].name}`, S.stages[k].id));
    select.replaceChildren(...options);
    if (options.some(o => o.value === previous)) select.value = previous;
}

function activeHead(state) {
    const anchor = state.lastReply ? readAudit(ctx().chat[state.lastReply.index]) : state.timeline;
    return anchor?.actions?.at(-1)?.id ?? anchor?.id;
}
let modalNode = null, modalHead = null;
function closeChoice() {
    modalNode?.remove(); modalNode = null; modalHead = null; choiceOpen = false;
    const s = stateOf();
    const fab = $id('nv2-fab');
    if (fab) fab.hidden = !s?.pending;
}
async function openChoice() {
    if (choiceOpen) return;
    const state = stateOf(); if (!state?.pending) return;
    const ref = scope(), head = activeHead(state);
    if (!head || generation) return;
    try {
        const S = await storyFor(state);
        if (!current(ref) || choiceOpen || generation || project(state, S, ref.chat).head !== head) return;
        const stage = stageFor(state, S);
        if (!stage?.choice || !state.pending) return;
        modalHead = head;
        choiceOpen = true;
        const overlay = document.createElement('div');
        overlay.className = 'nv2-overlay'; overlay.setAttribute('role', 'presentation');
        const dialog = document.createElement('section');
        dialog.className = 'nv2-dialog'; dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-label', 'Сюжетный выбор');
        const title = document.createElement('h3'); title.textContent = `🔀 ${stage.choice.question}`;
        dialog.append(title);
        stage.choice.options.forEach((opt, i) => {
            const button = document.createElement('button'); button.type = 'button';
            button.className = 'nv2-option'; button.textContent = opt.label;
            button.addEventListener('click', () => {
                if (!current(ref) || modalHead !== head || !state.pending) return;
                closeChoice();
                void runAction(async () => {
                    if (project(state, S, ref.chat).head !== head) return;
                    recordAction(state, S, ref.chat, 'choice', i);
                    await commit(state, S);
                    if (current(ref)) notify(`Выбрано: ${opt.label}`, 'success');
                });
            });
            dialog.append(button);
        });
        const later = document.createElement('button'); later.type = 'button'; later.className = 'nv2-later';
        later.textContent = 'Позже'; later.addEventListener('click', closeChoice);
        dialog.append(later);
        overlay.append(dialog);
        overlay.addEventListener('click', e => { if (e.target === overlay) closeChoice(); });
        overlay.addEventListener('keydown', e => {
            if (e.key === 'Escape') { e.preventDefault(); closeChoice(); }
            if (e.key === 'Tab') {
                const all = Array.from(dialog.querySelectorAll('button'));
                const first = all[0], last = all[all.length - 1];
                if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
                else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
            }
        });
        document.body.append(overlay); modalNode = overlay;
        dialog.querySelector('button')?.focus();
        render(state, S);
    } catch (error) { if (current(ref)) reportError(error); }
}
async function runAction(fn) {
    if (generation || reviewJob) { notify('Сначала завершится генерация или проверка ответа', 'warning'); return; }
    try { await fn(); }
    catch (error) { console.error('[Новелла]', error); notify(error?.message || String(error), 'error'); }
}

function changeStory(kind, value) {
    return runAction(async () => {
        const ref = scope();
        const { state, chat } = ref;
        if (!state) return;
        const S = await storyFor(state);
        if (!current(ref) || generation || reviewJob) return;
        migrate(state, S, chat);
        reconcile(state, S, chat);
        if (['mode', 'reviewProfile', 'depth'].includes(kind)) state[kind] = value;
        else recordAction(state, S, chat, kind, value);
        await commit(state, S);
        if (current(ref) && state.pending) void openChoice();
    });
}
function buildPanel() {
    const host = $id('extensions_settings2') || $id('extensions_settings');
    if (!host || $id('nv2-panel')) return;
    host.insertAdjacentHTML('beforeend', `
    <div class="nv2-panel" id="nv2-panel">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header"><b>🔀 Новелла с выбором v2.0.6</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
        <div class="inline-drawer-content">
          <label for="nv2-book">Сюжетный лорбук</label>
          <div class="nv2-row"><select class="text_pole" id="nv2-book"></select><button class="menu_button nv2-icon" id="nv2-refresh" type="button" title="Обновить">↻</button></div>
          <div class="nv2-row"><button class="menu_button nv2-main" id="nv2-start" type="button">▶ Запустить</button><button class="menu_button" id="nv2-choice" type="button" hidden>🔀 Выбор</button></div>
          <pre class="nv2-status" id="nv2-status"></pre>
          <div class="nv2-row"><button class="menu_button" id="nv2-back" type="button">⏮ Назад</button><button class="menu_button" id="nv2-next" type="button">⏭ Шаг выполнен</button></div>
          <div class="nv2-row"><select class="text_pole" id="nv2-stage"></select><button class="menu_button" id="nv2-go" type="button">Перейти</button></div>
          <label for="nv2-mode">Переход шагов</label>
          <select class="text_pole" id="nv2-mode"><option value="self">Самопроверка (0 дополнительных запросов)</option><option value="external">Внешний проверяющий (+1 запрос)</option><option value="manual">Вручную (0 дополнительных запросов)</option></select>
          <div id="nv2-review-options" hidden>
            <label for="nv2-review-profile">Модель для внешнего проверяющего — через профиль подключения</label>
            <div class="nv2-row"><select class="text_pole" id="nv2-review-profile"><option value="">Текущая модель (дорого, если флагман)</option></select><button class="menu_button nv2-icon" id="nv2-review-refresh" type="button" title="Обновить профили">↻</button></div>
            <small>Чтобы выбрать дешёвую модель, заранее создай для неё профиль в Connection Manager SillyTavern. Выбор профиля не меняет модель основного чата.</small>
          </div>
          <label for="nv2-depth">Глубина системного инжекта</label>
          <select class="text_pole" id="nv2-depth"><option value="0">0 — после истории (по умолчанию)</option><option value="2">2 — как в старом «Цирке»</option></select>
          <div class="nv2-row"><button class="menu_button" id="nv2-off" type="button">✖ Выключить</button></div>
          <small>⚠️ Для скрытия &lt;nv_state&gt; и &lt;nv_check&gt; установи оба Regex из файла novella-choice-regex-v2.0.3.json через встроенный Regex SillyTavern. Расширение сохраняет теги в истории для модели и не прячет их само. Не активируй сценарный лорбук через обычный World Info.</small>
        </div>
      </div>
    </div>`);
    const fab = document.createElement('button'); fab.id = 'nv2-fab'; fab.className = 'nv2-fab';
    fab.type = 'button'; fab.textContent = '🔀 Сделать выбор'; fab.hidden = true;
    fab.addEventListener('click', openChoice); document.body.append(fab);
    $id('nv2-review-refresh').addEventListener('click', () => runAction(fillProfiles));
    $id('nv2-review-profile').addEventListener('change', () => changeStory('reviewProfile', $id('nv2-review-profile').value));
    $id('nv2-refresh').addEventListener('click', () => runAction(async () => { bookCache.clear(); await fillBooks(); notify('Список обновлён'); }));
    $id('nv2-start').addEventListener('click', () => runAction(async () => {
        const ref = scope();
        const name = $id('nv2-book').value;
        if (!name) throw new Error('Выбери лорбук');
        bookCache.delete(name);
        const S = collect(await loadBook(name));
        if (!current(ref) || generation || reviewJob) return;
        if (!S.order.length) throw new Error('Не нашла стадий в лорбуке');
        if (S.warnings.length) notify('Проверь сюжет: ' + S.warnings.slice(0, 2).join('; '), 'warning');
        const state = createState(name, S);
        if (!ctx().chatMetadata) throw new Error('Не удалось получить метаданные чата');
        startSession(state, ref.chat);
        ctx().chatMetadata[MOD] = state;
        closeChoice();
        await commit(state, S);
        if (stateOf() === state) notify('Сюжет запущен в текущем чате', 'success');
    }));
    $id('nv2-choice').addEventListener('click', openChoice);
    $id('nv2-next').addEventListener('click', () => changeStory('next'));
    $id('nv2-back').addEventListener('click', () => changeStory('back'));
    $id('nv2-go').addEventListener('click', () => changeStory('goto', $id('nv2-stage').value));
    $id('nv2-mode').addEventListener('change', () => changeStory('mode', $id('nv2-mode').value));
    $id('nv2-depth').addEventListener('change', () => changeStory('depth', Number($id('nv2-depth').value)));
    $id('nv2-off').addEventListener('click', () => runAction(async () => {
        closeChoice();
        const c = ctx(); if (c.chatMetadata) delete c.chatMetadata[MOD];
        injectCurrent(null, null); render(null, null);
        await c.saveMetadata?.();
    }));
}

// Generate('regenerate') removes the assistant message before running
// interceptors. Capture its prefix before ST emits MESSAGE_DELETED.
async function onAfterCommands(type, options, dryRun) {
    if (dryRun || /quiet|impersonate/.test(type)) return;
    regeneration = stoppedReply = null;
    const ref = scope();
    const { state, chat } = ref;
    const old = chat.at(-1);
    if (!state || type !== 'regenerate' || !old || old.is_user || old.is_system) return;
    try {
        const S = await storyFor(state);
        if (!current(ref)) return;
        migrate(state, S, chat);
        const cursor = project(state, S, chat, chat.length - 1);
        regeneration = { ...ref, cursor, old, index: chat.length - 1 };
    } catch (error) {
        if (current(ref)) regeneration = { ...ref, error };
    }
}

window.novellaChoiceBeforeGenerate = async function (_chat, _contextSize, abort, type) {
    if (/quiet|impersonate/.test(type)) return;
    const ref = scope();
    const { state, chat } = ref;
    if (!state) return inactive(abort);
    const prior = type === 'regenerate' && current(regeneration) ? regeneration : null;
    regeneration = null;
    try {
        if (prior?.error) throw prior.error;
        const S = await storyFor(state);
        if (!current(ref)) { abort(true); return; }
        discardStaleReview();
        if (reviewJob || generation) {
            abort(true); notify('Проверка предыдущего ответа ещё не завершена', 'warning'); return;
        }
        migrate(state, S, chat);
        const target = ['swipe', 'continue'].includes(type) ? chat.at(-1) : null;
        const index = target ? chat.length - 1 : chat.length;
        const cursor = prior || target ? project(state, S, chat, index) : reconcile(state, S, chat);
        if (prior && (prior.index !== index || prior.cursor.head !== cursor.head)) {
            throw new Error('История изменилась во время регенерации. Повтори запрос.');
        }
        if (cursor.changed) commit(state, S, false);
        if (cursor.snap.pending) {
            abort(true); notify('Сначала выбери вариант продолжения', 'warning'); void openChoice(); return;
        }
        closeChoice();
        injectCurrent({ ...state, ...cursor.snap }, S);
        generation = {
            ...ref, story: S, type, cursor, target, index, old: prior?.old,
            sid: target?.swipe_id, previous: chat[index - 1], previousStream: ctx().streamingProcessor,
        };
    } catch (error) {
        abort(true);
        if (current(ref)) reportError(error);
    }
};

async function onGenerationEnd(stopped) {
    regeneration = null;
    if (reviewJob && !stopped) void checkExternally(reviewJob);
    const request = generation;
    if (!current(request)) return;
    const stream = ctx().streamingProcessor;
    const msg = responseFor(request);
    if (msg && (request.type !== 'continue' || (stream && stream !== request.previousStream))) {
        // Streaming unblocks the UI (GENERATION_ENDED) *before* MESSAGE_RECEIVED.
        // On a stream error a swipe may never receive MESSAGE_RECEIVED.
        if (!stopped && !stream?.isStopped && !stream?.abortController?.signal.aborted) {
            request.ended = true;
            return;
        }
        request.interrupted = true;
        onMessageReceived(request.index, request.type);
        stoppedReply = { ...request, msg, sid: msg.swipe_id, id: readAudit(msg)?.id };
        if (stream?.isStopped) await saveState(request.state);
        return;
    }
    generation = null;
    if (request.type === 'swipe' && request.target?.swipe_id === request.target?.swipes?.length) {
        // ST will clamp the empty slot back to the previous variant in endSwipe.
        injectCurrent(request.state, request.story);
        render(request.state, request.story);
        return;
    }
    // A cancelled regenerate may actually have removed the reply. Trust only
    // what ST retained (including a restored original if one exists).
    await refreshUI();
}

async function onHistoryChanged() {
    discardStaleReview();
    generation = stoppedReply = null;
    closeChoice();
    await refreshUI();
}

async function onChatChanged() {
    epoch++;
    generation = regeneration = reviewJob = stoppedReply = null;
    closeChoice();
    injectCurrent(null, null);
    await refreshUI();
    await fillBooks();
    await fillProfiles();
    document.querySelectorAll('#chat .mes[mesid]').forEach(el => updateRenderedNotice(Number(el.getAttribute('mesid'))));
}

async function startup() {
    buildPanel();
    const c = ctx(), ev = c.event_types;
    c.eventSource.on(ev.GENERATION_AFTER_COMMANDS, onAfterCommands);
    c.eventSource.on(ev.GENERATION_ENDED, () => onGenerationEnd(false));
    c.eventSource.on(ev.GENERATION_STOPPED, () => onGenerationEnd(true));
    c.eventSource.on(ev.MESSAGE_RECEIVED, onMessageReceived);
    c.eventSource.on(ev.CHARACTER_MESSAGE_RENDERED, updateRenderedNotice);
    c.eventSource.on(ev.CHAT_CHANGED, onChatChanged);
    c.eventSource.on(ev.MESSAGE_DELETED, () => {
        if (current(regeneration) && regeneration.index === ctx().chat.length
            && !ctx().chat.includes(regeneration.old)) return;
        // A repeated notification for the already removed regenerate target
        // must not discard the request now using that same prefix.
        if (current(generation) && generation.old && generation.index === generation.chat.length
            && generation.previous === generation.chat.at(-1)
            && ctx().streamingProcessor === generation.previousStream) return;
        return onHistoryChanged();
    });
    // deleteSwipe emits MESSAGE_SWIPE_DELETED before loading the survivor.
    // Its subsequent MESSAGE_SWIPED is the first event with coherent extra.
    c.eventSource.on(ev.MESSAGE_SWIPED, async index => {
        const msg = ctx().chat[index];
        if (!msg || msg.swipe_id === msg.swipes?.length) return;
        await onHistoryChanged();
        updateRenderedNotice(index);
    });
    if (ev.WORLDINFO_UPDATED) c.eventSource.on(ev.WORLDINFO_UPDATED, () => { bookCache.clear(); });
    if (ev.WORLDINFO_SETTINGS_UPDATED) c.eventSource.on(ev.WORLDINFO_SETTINGS_UPDATED, () => { bookCache.clear(); });
    await onChatChanged();
    if (stateOf()?.pending) void openChoice();
}
jQuery(() => { void startup().catch(e => console.error('[Новелла] Ошибка запуска', e)); });
