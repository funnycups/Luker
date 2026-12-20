// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Ready-made memory structures. A template replaces the editor's type list
// (unsaved until saved). The event type is always kept as it is: memory-graph
// relies on it. Built-in ids (character_sheet / location_state / thread)
// reuse Luker's own default spec, so its tuned rules come along.

import { i18n, i18nFormat } from '../i18n.js';

const col = (key, labelKey, hintKey) => ({
    key,
    get label() { return i18n(labelKey); },
    get hint() { return i18n(hintKey); },
});

/** A type the template defines itself. */
function custom(id, labelKey, introKey, columns, { always = false, latest = true, required = ['title'], keywords = [] } = {}) {
    return {
        id,
        get label() { return i18n(labelKey); },
        get intro() { return i18n(introKey); },
        columns,
        always,
        latest,
        required,
        get keywords() { return keywords.map(k => i18n(k)); },
    };
}

function template(id, nameKey, noteKey, types) {
    return {
        id,
        get name() { return i18n(nameKey); },
        get note() { return i18n(noteKey); },
        types,
    };
}

export const TEMPLATES = [
    template(
        'simple',
        'Streamlined',
        'Records only events, characters and plot threads. Few entries, low cost, good for cheap models.',
        ['character_sheet', 'thread'],
    ),
    template(
        'romance',
        'Romance and daily life',
        'Focuses on how the relationship changes, promises and memorable moments.',
        [
            'character_sheet',
            custom('relationship', 'Relationship', 'The long-term state between two characters. Update only when the relationship really changes.', [
                col('title', 'Both sides', 'Names of both sides, in the format "A × B"'),
                col('stage', 'Relationship stage', 'Current stage, for example: just met, flirting, dating, cold war'),
                col('feeling', 'Feelings', 'How each side truly feels about the other now, in a sentence or two'),
                col('promise', 'Promises', 'Promises between them not yet kept, leave empty if none'),
            ], { always: true, required: ['title', 'stage'], keywords: ['Relationship', 'feelings', 'Promises', 'confession'] }),
            custom('moment', 'Memorable moment', 'Important moments worth bringing up later: firsts, confessions, gifts, fights and making up. Not ordinary daily life.', [
                col('title', 'Name', 'A short name, for example: first date'),
                col('when', 'Time', 'Time in the story, for example: evening of the third day'),
                col('detail', 'What happened', 'What happened and the key things said, at most 80 characters'),
                col('meaning', 'Meaning', 'How this affected their relationship'),
            ], { latest: false, keywords: ['anniversary', 'first time', 'gift', 'memory'] }),
            'location_state',
        ],
    ),
    template(
        'adventure',
        'Fantasy adventure',
        'Records quest progress, important items and factions. Good for tabletop-style play and long adventures.',
        [
            'character_sheet',
            'location_state',
            custom('quest', 'Quest', 'A quest or commission with a clear goal that lasts several turns or more.', [
                col('title', 'Quest name', 'A short quest name, at most 10 characters'),
                col('status', 'State', 'Only one of: in progress / completed / failed / abandoned'),
                col('goal', 'Goal', 'What must be achieved and who asked for it'),
                col('progress', 'Progress', 'How far it has got and what to do next'),
                col('reward', 'Reward', 'The promised reward, leave empty if none'),
            ], { always: true, required: ['title', 'status', 'goal'], keywords: ['Quest', 'commission', 'Goal'] }),
            custom('item', 'Item', 'Important items that affect the plot: keys, tokens, artifacts, key props. Not ordinary consumables.', [
                col('title', 'Name', 'The formal name of the item'),
                col('owner', 'Holder', 'Who has it now, write "whereabouts unknown" if lost'),
                col('effect', 'What it does', 'What it can do and its limits'),
                col('state', 'State', 'Intact, damaged, used up and so on'),
            ], { keywords: ['Item', 'prop', 'equipment', 'artifact'] }),
            custom('faction', 'Faction', 'Groups such as organizations, countries, sects and guilds.', [
                col('title', 'Name', 'The formal name of the faction'),
                col('leader', 'Leader', 'Who leads it now'),
                col('stance', 'Stance', 'Friendly, neutral or hostile toward the protagonists, and why'),
                col('note', 'Key points', 'Long-lasting facts such as size, base and purpose, at most 60 characters'),
            ], { keywords: ['Faction', 'organization', 'camp', 'country'] }),
        ],
    ),
    template(
        'mystery',
        'Mystery',
        'Records clues and open questions, so the AI stays consistent and does not give away answers.',
        [
            'character_sheet',
            'location_state',
            custom('clue', 'Clue', 'Specific evidence or testimony found during the investigation.', [
                col('title', 'Name', 'A short name, for example: bloodstained handkerchief'),
                col('found', 'How it was found', 'Where, by whom and when it was found'),
                col('content', 'Content', 'What the clue itself shows, facts only, no speculation'),
                col('points_to', 'Points to', 'Which person or open question it seems related to'),
            ], { required: ['title', 'content'], keywords: ['Clue', 'evidence', 'testimony'] }),
            custom('question', 'Open question', 'A puzzle not yet solved. Once solved, set the state to "solved" and write the answer.', [
                col('title', 'Question', 'Write it as a question, for example: how did the killer leave the locked room'),
                col('status', 'State', 'Only one of: unsolved / solved'),
                col('known', 'Known', 'Relevant facts known so far'),
                col('suspects', 'Suspects', 'Possible answers or suspects'),
            ], { always: true, required: ['title', 'status'], keywords: ['puzzle', 'Open question', 'truth', 'Suspects'] }),
        ],
    ),
    template(
        'life',
        'Life simulation',
        'Records schedules, to-dos and belongings. Good for daily life, management and raising stories.',
        [
            'character_sheet',
            custom('status', 'State', 'A character\'s changing state: stamina, mood, money, skill levels and so on.', [
                col('title', 'Character sheet', 'Whose state this is, name only'),
                col('condition', 'Body and mood', 'Current stamina, health and mood'),
                col('money', 'Money', 'Money on hand, as a specific number'),
                col('skills', 'Skill list', 'Learned skills and proficiency'),
            ], { always: true, keywords: ['State', 'stamina', 'mood', 'Money'] }),
            custom('todo', 'To-do', 'Things promised or planned.', [
                col('title', 'Task', 'The thing to do, in one sentence'),
                col('status', 'State', 'Only one of: to do / done / cancelled'),
                col('due', 'Time', 'When it must be done, leave empty if none'),
                col('note', 'Side notes', 'Who is involved and what to prepare'),
            ], { always: true, required: ['title', 'status'], keywords: ['To-do', 'plan', 'arranged', 'schedule'] }),
            custom('belonging', 'Item', 'Things a character owns or receives.', [
                col('title', 'Name', 'Item name'),
                col('owner', 'Owner', 'Who it belongs to'),
                col('count', 'Quantity', 'How many'),
                col('note', 'Explanation', 'Origin or use, in one sentence'),
            ], { keywords: ['Item', 'gift', 'buy', 'obtain'] }),
            'location_state',
        ],
    ),
];

// 根据题材模板自定义类型的名称与列定义生成清晰实用的结构化提取规范，避免留空导致模型随意乱填
function buildTemplateExtractionInstructions(def) {
    const typeName = String(def.label || def.id || '').trim();
    const intro = String(def.intro || '').trim();
    const requiredSet = new Set(Array.isArray(def.required) ? def.required : []);
    const colLines = (Array.isArray(def.columns) ? def.columns : []).map((c) => {
        const reqTag = requiredSet.has(c.key)
            ? i18n('(required)')
            : i18n('(optional — leave empty unless explicitly stated)');
        const hint = String(c.hint || c.label || '').trim();
        return i18nFormat('- ${0} (${1}) ${2}: ${3}', c.key, c.label || c.key, reqTag, hint);
    });
    const dedupRule = def.latest
        ? i18n('Check existing nodes with the same name before writing: update matching fields in place instead of creating duplicate entries.')
        : i18n('Add an entry only for key moments worth recalling later, and skip trivial everyday transitions.');
    return [
        i18nFormat('Write only when this turn introduces clear "${0}" facts or state changes — skip by default and do not guess or record fleeting emotions or small talk.', typeName),
        intro ? i18nFormat('Scope: ${0}', intro) : '',
        dedupRule,
        i18n('Field rules:'),
        ...colLines,
    ].filter(Boolean).join('\n');
}

/** Converts a template's own type into a memory-graph spec. */
function toSpec(def) {
    const keys = def.columns.map(c => c.key);
    return {
        id: def.id,
        label: def.label,
        tableName: `${def.id}_table`,
        tableColumns: keys,
        embeddingColumns: keys.slice(),
        level: 'semantic',
        extractHint: def.intro,
        extractionInstructions: buildTemplateExtractionInstructions(def),
        extractEveryN: 1,
        keywords: def.keywords.slice(),
        columnHints: Object.fromEntries(def.columns.map(c => [c.key, c.hint])),
        requiredColumns: def.required.filter(k => keys.includes(k)),
        forceUpdate: false,
        editable: true,
        alwaysInject: def.always,
        latestOnly: def.latest,
        primaryKeyColumns: def.latest && keys.includes('title') ? ['title'] : [],
        compression: { mode: 'none', threshold: 6, fanIn: 3, maxDepth: 6, keepRecentLeaves: 0, summarizeInstruction: '' },
    };
}

/**
 * The type list a template produces.
 * @param {object} template one of TEMPLATES
 * @param {object[]} current specs now in the editor (its event type is kept)
 * @param {object[]} defaults Luker's default specs
 * @returns {{ types: object[], labels: object }} labels: column names to show
 */
export function buildTemplate(template, current = [], defaults = []) {
    const byId = (specs, id) => (specs || []).find(s => String(s?.id) === id);
    const clone = (v) => JSON.parse(JSON.stringify(v));
    const types = [];
    const labels = {};
    const event = byId(current, 'event') || byId(defaults, 'event');
    if (event) types.push(clone(event));
    for (const entry of template.types) {
        if (typeof entry === 'string') {
            const spec = byId(defaults, entry) || byId(current, entry);
            if (spec) types.push(clone(spec));
            continue;
        }
        types.push(toSpec(entry));
        labels[entry.id] = Object.fromEntries(entry.columns.map(c => [c.key, c.label]));
    }
    return { types, labels };
}

/** Names of the types a template contains, for the picker. */
export function templateTypeNames(template, nameOf) {
    return ['event', ...template.types].map(entry => (typeof entry === 'string' ? nameOf(entry) : entry.label));
}
