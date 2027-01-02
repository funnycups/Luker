// statsHelper.js
import { moment } from '../lib.js';
import { getRequestHeaders, characters, this_chid, getCharacterFirstMessage } from '../script.js';
import { humanizeGenTime } from './RossAscends-mods.js';
import { callGenericPopup, POPUP_TYPE } from './popup.js';
import { registerDebugFunction } from './power-user.js';
import { t, translate } from './i18n.js';
import { addMessageCounts, calculateTotalStats, ensureCharacterStats, getMessageCounts, normalizeStats } from './lib/character-stats.js';

let charStats = {};

/** The last queued stats operation. */
let statsQueue = Promise.resolve();

/**
 * Runs operations that load, change and save the stats one after another, so none of them
 * saves counters it loaded before the previous one finished.
 *
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function queueStatsOperation(task) {
    const run = statsQueue.then(task);
    statsQueue = run.then(() => undefined, () => undefined);
    return run;
}

/**
 * Creates an HTML stat block.
 *
 * @param {string} statName - The name of the stat to be displayed.
 * @param {number|string} statValue - The value of the stat to be displayed.
 * @returns {string} - An HTML string representing the stat block.
 */
function createStatBlock(statName, statValue) {
    return `<div class="rm_stat_block">
                <div class="rm_stat_name">${statName}:</div>
                <div class="rm_stat_value">${statValue}</div>
            </div>`;
}

/**
 * Generates an HTML report of stats.
 *
 * This function creates an HTML report from the provided stats, including chat age,
 * chat time, number of user messages and character messages, word count, and swipe count.
 * The stat blocks are tailored depending on the stats type ("User" or "Character").
 *
 * @param {string} statsType - The type of stats (e.g., "User", "Character").
 * @param {Object} stats - The stats data. Expected keys in this object include:
 *      total_gen_time - total generation time
 *      date_first_chat - timestamp of the first chat
 *      date_last_chat - timestamp of the most recent chat
 *      user_msg_count - count of user messages
 *      non_user_msg_count - count of non-user messages
 *      user_word_count - count of words used by the user
 *      non_user_word_count - count of words used by the non-user
 *      total_swipe_count - total swipe count
 */
function createHtml(statsType, stats) {
    // Get time string
    let timeStirng = humanizeGenTime(stats.total_gen_time);
    let chatAge = t`Never`;
    if (stats.date_first_chat > 0 && stats.date_first_chat <= Date.now()) {
        chatAge = `${moment
            .duration(stats.date_last_chat - stats.date_first_chat)
            .humanize()} ago`;
    }
    let statsTypeTranslated = translate(statsType, `stats_header_${statsType}`);

    // Create popup HTML with stats
    let html = '<h3>' + t`${statsTypeTranslated} Stats` + '</h3>';
    if (statsType === 'User') {
        html += createStatBlock(t`Chatting Since`, chatAge);
    } else {
        html += createStatBlock(t`First Interaction`, chatAge);
    }
    html += createStatBlock(t`Chat Time`, timeStirng);
    html += createStatBlock(t`User Messages`, stats.user_msg_count);
    html += createStatBlock(
        t`Character Messages`,
        stats.non_user_msg_count - stats.total_swipe_count,
    );
    html += createStatBlock(t`User Words`, stats.user_word_count);
    html += createStatBlock(t`Character Words`, stats.non_user_word_count);
    html += createStatBlock(t`Swipes`, stats.total_swipe_count);

    return callGenericPopup(html, POPUP_TYPE.TEXT);
}

/**
 * Handles the user stats by getting them from the server, calculating the total and generating the HTML report.
 */
async function userStatsHandler() {
    // Get stats from server and calculate the totals
    const totalStats = await queueStatsOperation(async () => {
        await getStats();
        return calculateTotalStats(charStats);
    });

    // Create HTML with stats
    createHtml('User', totalStats);
}

/**
 * Handles the character stats by getting them from the server and generating the HTML report.
 *
 * @param {Object} characters - Object containing character data.
 * @param {string} this_chid - The character id.
 */
async function characterStatsHandler(characters, this_chid) {
    const character = characters[this_chid];
    if (!character) return;
    const myStats = await queueStatsOperation(async () => {
        await getStats();
        const { entry, created } = ensureCharacterStats(charStats, character.avatar, getCharacterFirstMessage(character));
        if (created) await updateStats().catch(error => console.error('Failed to update stats', error));
        return entry;
    });
    // Create HTML with stats
    createHtml('Character', myStats);
}

/**
 * Fetches the character stats from the server.
 */
async function getStats() {
    const response = await fetch('/api/stats/get', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({}),
        cache: 'no-cache',
    });

    if (!response.ok) {
        toastr.error(t`Stats could not be loaded. Try reloading the page.`);
        throw new Error('Error getting stats');
    }
    charStats = normalizeStats(await response.json());
}

/**
 * Asynchronously recreates the stats file from chat files.
 *
 * Sends a POST request to the "/api/stats/recreate" endpoint. If the request fails,
 * it displays an error notification and throws an error.
 *
 * @throws {Error} If the request to recreate stats is unsuccessful.
 */
async function recreateStats() {
    const response = await fetch('/api/stats/recreate', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({}),
        cache: 'no-cache',
    });

    if (!response.ok) {
        toastr.error(t`Stats could not be loaded. Try reloading the page.`);
        throw new Error('Error getting stats');
    } else {
        toastr.success(t`Stats file recreated successfully!`);
    }
}

/**
 * Sends a POST request to the server to update the statistics.
 */
async function updateStats() {
    const response = await fetch('/api/stats/update', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(charStats),
    });

    if (response.status !== 200) {
        console.error('Failed to update stats');
        console.log(response.status);
    }
}

/**
 * Handles stat processing for messages.
 *
 * @param {Object} line - Object containing message data.
 * @param {string} type - The type of the message processing (e.g., 'append', 'continue', 'appendFinal', 'swipe').
 * @param {Object} characters - Object containing character data.
 * @param {string} this_chid - The character id.
 * @param {string} oldMessage - The old message that's being processed.
 */
async function statMesProcess(line, type, characters, this_chid, oldMessage) {
    if (this_chid === undefined || characters[this_chid] === undefined) {
        return;
    }
    // The character list can change while earlier operations finish.
    const character = characters[this_chid];
    await queueStatsOperation(async () => {
        await getStats();
        const { entry } = ensureCharacterStats(charStats, character.avatar, getCharacterFirstMessage(character));
        // Read the message only now: it can change while this operation waits for earlier ones.
        addMessageCounts(entry, getMessageCounts(line, type, oldMessage));
        await updateStats();
    });
}

export function initStats() {
    $('.rm_stats_button').on('click', function () {
        characterStatsHandler(characters, this_chid);
    });
    // Wait for debug functions to load, then add the refresh stats function
    registerDebugFunction('refreshStats', 'Refresh Stat File', 'Recreates the stats file based on existing chat files', () => queueStatsOperation(recreateStats));
}

export { userStatsHandler, characterStatsHandler, getStats, statMesProcess, charStats };
