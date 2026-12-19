import fs from 'node:fs';
import path from 'node:path';

import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

/**
 * Gets the path to the sprites folder for the provided character name.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {string} name Character name
 * @param {boolean} isSubfolder Whether the name contains a subfolder
 * @returns {string | null} Path to the sprites folder, or null if the name is invalid
 */
export function getSpritesPath(directories, name, isSubfolder) {
    if (isSubfolder) {
        const nameParts = name.split('/');
        const characterName = sanitize(nameParts[0]);
        const subfolderName = sanitize(nameParts[1]);

        if (!characterName || !subfolderName) {
            return null;
        }

        return path.join(directories.characters, characterName, subfolderName);
    }

    name = sanitize(name);

    if (!name) {
        return null;
    }

    return path.join(directories.characters, name);
}

/**
 * Imports base64-encoded character expression sprites from embedded card extension data
 * into the character's sprites directory and strips the imported arrays from `data`.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {object} data Parsed character card data
 * @returns {void}
 */
export function importRisuSprites(directories, data) {
    try {
        const name = data?.data?.name;
        const risuData = data?.data?.extensions?.risuai;

        if (!risuData || !name) {
            return;
        }

        let images = [];

        if (Array.isArray(risuData.additionalAssets)) {
            images = images.concat(risuData.additionalAssets);
        }

        if (Array.isArray(risuData.emotions)) {
            images = images.concat(risuData.emotions);
        }

        if (images.length === 0) {
            return;
        }

        const spritesPath = getSpritesPath(directories, name, false);
        if (!spritesPath) {
            return;
        }

        if (!fs.existsSync(spritesPath)) {
            fs.mkdirSync(spritesPath, { recursive: true });
        }

        if (!fs.statSync(spritesPath).isDirectory()) {
            return;
        }

        console.info(`Found ${images.length} embedded sprites for ${name}. Writing to disk.`);
        const files = fs.readdirSync(spritesPath);

        outer: for (const [label, fileBase64] of images) {
            for (const file of files) {
                if (path.parse(file).name === label) {
                    console.warn(`Sprite ${label} for ${name} already exists. Skipping.`);
                    continue outer;
                }
            }

            const filename = label + '.png';
            const pathToFile = path.join(spritesPath, sanitize(filename));
            writeFileAtomicSync(pathToFile, fileBase64, { encoding: 'base64' });
        }

        delete data.data.extensions.risuai.additionalAssets;
        delete data.data.extensions.risuai.emotions;
    } catch (error) {
        console.error(error);
    }
}
