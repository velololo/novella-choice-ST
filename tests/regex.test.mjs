import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installRegex } from '../regex.mjs';

const file = new URL('../novella-choice-regex-v2.0.3.json', import.meta.url);
const rules = JSON.parse(readFileSync(file, 'utf8'));
const load = async url => {
    assert.equal(url.href, file.href);
    return { ok: true, json: async () => structuredClone(rules) };
};

function profile(regex = []) {
    const settings = { regex, disabledExtensions: [], novella_choice: { existing: true } };
    let saves = 0;
    const context = { extensionSettings: settings, saveSettingsDebounced: () => saves++ };
    return { context, settings, saves: () => saves };
}

test('first load installs the original Global rules once and keeps unrelated settings', async () => {
    const other = { id: 'existing', scriptName: 'Unrelated' };
    const { context, settings, saves } = profile([other]);
    await Promise.all([installRegex(context, load), installRegex(context, load)]);
    assert.deepEqual(settings.regex, [other, ...rules]);
    assert.equal(settings.novella_choice.existing, true);
    assert.equal(saves(), 1);
    settings.regex.pop();
    const reloaded = { ...context, extensionSettings: structuredClone(settings) };
    await installRegex(reloaded, () => assert.fail('must not fetch or reinstall after deletion'));
    assert.deepEqual(reloaded.extensionSettings.regex, [other, rules[0]]);
    assert.equal(saves(), 1);
});

test('manual imports with regenerated IDs, changed settings and renamed copies are respected', async () => {
    const display = { ...rules[0], id: 'manual', disabled: true, findRegex: '/custom/' };
    const prompt = { ...rules[1], id: 'copy', scriptName: 'Saved copy', minDepth: 8 };
    const { context, settings } = profile([display, prompt]);
    await installRegex(context, load);
    assert.deepEqual(settings.regex, [display, prompt]);
    assert.equal(settings.regex[0].disabled, true);
    assert.equal(settings.regex[1].minDepth, 8);
});

test('a partial import gets only the missing rule', async () => {
    const kept = { ...rules[1], scriptName: 'Edited', findRegex: '/other/' };
    const { context, settings } = profile([kept]);
    await installRegex(context, load);
    assert.deepEqual(settings.regex, [kept, rules[0]]);
});

test('disabled Regex stays disabled, no registration until enabled', async () => {
    const { context, settings, saves } = profile();
    settings.disabledExtensions.push('regex');
    assert.equal(await installRegex(context, () => assert.fail()), 'disabled');
    assert.equal(saves(), 0);
    assert.deepEqual(settings.disabledExtensions, ['regex']);
    assert.deepEqual(settings.regex, []);
    settings.disabledExtensions = [];
    await installRegex(context, load);
    assert.deepEqual(settings.regex, rules);
});

test('failed or incomplete local file does not leave a partial installation', async () => {
    const { context, settings, saves } = profile();
    await assert.rejects(installRegex(context, async () => ({ ok: false, status: 404 })), /404/);
    await assert.rejects(installRegex(context, async () => ({ ok: true, json: () => [rules[0]] })));
    assert.equal(saves(), 0);
    assert.deepEqual(settings.regex, []);
    await installRegex(context, load);
    assert.deepEqual(settings.regex, rules);
});

test('the two AI Output filters apply only to display or prompts at depth 5 and above', () => {
    const [display, prompt] = rules;
    for (const rule of rules) {
        assert.deepEqual(rule.placement, [2]);
        assert.equal(rule.disabled, false);
        assert.equal(rule.maxDepth, null);
        const [, pattern, flags] = rule.findRegex.match(/^\/(.+)\/([a-z]+)$/);
        const mask = s => s.replace(new RegExp(pattern, flags), rule.replaceString);
        const raw = '</think><nv_state>\nstage: alpha\n</nv_state>\r\nProse.\n<nv_check>complete: yes</nv_check>';
        assert.equal(mask(raw).trim(), 'Prose.');
        assert.equal(mask('Prose.\n<nv_check>'), 'Prose.\n<nv_check>');
        assert.equal(mask('Ordinary <other>text</other>'), 'Ordinary <other>text</other>');
    }
    assert.deepEqual([display.markdownOnly, display.promptOnly, display.minDepth], [true, false, null]);
    assert.deepEqual([prompt.markdownOnly, prompt.promptOnly, prompt.minDepth], [false, true, 5]);
});
