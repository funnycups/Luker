// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Gets the text of a prompt message without the attachment text in front of it.
 * @param {ChatMessage} message Prompt message
 * @returns {string} Message text
 */
export function getTextWithoutAttachments(message) {
    const fileLength = message?.extra?.fileLength || 0;
    return String(message?.mes || '').substring(fileLength).trim();
}

/**
 * Replaces the attachment text in front of a prompt message.
 * @param {ChatMessage} message Prompt message
 * @param {number} fileLength Length of the old attachment text, read when the prompt was built
 * @param {string} attachmentText New attachment text
 */
export function replaceAttachmentText(message, fileLength, attachmentText) {
    const prefix = `${attachmentText}\n\n`;
    message.mes = prefix + message.mes.substring(fileLength);
    // The prompt message shares its extra object with the message in the chat and with other prompts.
    message.extra = { ...message.extra, fileLength: prefix.length };
}
