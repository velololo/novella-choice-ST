// ST's Global Regex list belongs to the account, independently of any story.
const bundle = new URL('./novella-choice-regex-v2.0.3.json', import.meta.url);

function sameRule(existing, rule) {
    // ST gives imported scripts a new UUID. Recognize renamed copies as well
    // as user-edited or disabled originals, without resetting their settings.
    return existing?.id === rule.id || existing?.scriptName === rule.scriptName
        || (existing?.findRegex === rule.findRegex && existing.placement?.includes(2)
            && !!existing.markdownOnly === rule.markdownOnly && !!existing.promptOnly === rule.promptOnly);
}

export async function installRegex({ extensionSettings: settings, saveSettingsDebounced }, load = fetch) {
    if (settings?.disabledExtensions?.includes('regex')) return 'disabled';
    if (!Array.isArray(settings?.regex) || typeof saveSettingsDebounced !== 'function') return 'unavailable';
    // Remember first setup even if both rules were already present. Deleting
    // a Global rule later is a user decision, not a reason to reinstall it.
    if (settings.novella_choice?.regexInstalled) return 'ready';

    const response = await load(bundle);
    if (!response.ok) throw new Error(`Regex HTTP ${response.status}`);
    const rules = await response.json();
    if (!Array.isArray(rules) || rules.length !== 2 || !rules.every(r => r?.id && r.scriptName && r.findRegex)) {
        throw new Error('Некорректный файл правил Novella Choice');
    }
    if (settings.novella_choice?.regexInstalled) return 'ready';
    const missing = rules.filter(rule => !settings.regex.some(item => sameRule(item, rule)));
    settings.regex.push(...missing);
    (settings.novella_choice ??= {}).regexInstalled = true;
    saveSettingsDebounced();
    return 'ready';
}
