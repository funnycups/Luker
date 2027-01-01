import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

test.describe('Quick Reply context menu links', () => {
    test.beforeEach(testSetup.awaitST);

    for (const operation of ['duplicate', 'copy']) {
        test(`should stay on both quick replies after ${operation}`, async ({ page }) => {
            await page.evaluate(async (operation) => {
                const { Popup } = await import('./scripts/popup.js');
                const { QuickReply } = await import('./scripts/extensions/quick-reply/src/QuickReply.js');
                const { QuickReplySet } = await import('./scripts/extensions/quick-reply/src/QuickReplySet.js');
                const { SettingsUi } = await import('./scripts/extensions/quick-reply/src/ui/SettingsUi.js');

                QuickReplySet.prototype.performSave = async () => {};
                const addSet = (name, qrList = []) => {
                    const set = QuickReplySet.from({ name });
                    QuickReplySet.list.push(set);
                    set.qrList = qrList.map(qr => QuickReply.from(qr));
                    set.init();
                    return set;
                };
                addSet('Submenu');
                const source = addSet('Source', [{ id: 1, label: 'Go', contextList: [{ set: 'Submenu', isChained: true }] }]);
                window.linksOf = name => QuickReplySet.get(name).qrList.at(-1)?.contextList.map(link => link.toJSON());

                if (operation === 'duplicate') {
                    Popup.show.input = async () => 'Target';
                    const settingsUi = new SettingsUi({});
                    settingsUi.currentQrSet = source;
                    settingsUi.currentSet = document.createElement('select');
                    settingsUi.currentSet.append(...QuickReplySet.list.map(set => new Option(set.name)));
                    settingsUi.onQrSetChange = () => {};
                    settingsUi.prepareGlobalSetList = () => {};
                    settingsUi.prepareChatSetList = () => {};
                    settingsUi.prepareCharacterSetList = () => {};
                    await settingsUi.duplicateQrSet();
                } else {
                    addSet('Target');
                    void source.qrList[0].onTransfer(source.qrList[0]);
                }
            }, operation);

            if (operation === 'copy') {
                await page.locator('dialog[open] select').selectOption('Target');
                await page.locator('dialog[open] .qr--copy').click();
            }

            const links = [{ set: 'Submenu', isChained: true }];
            await expect.poll(() => page.evaluate(() => window.linksOf('Target'))).toEqual(links);
            expect(await page.evaluate(() => window.linksOf('Source'))).toEqual(links);
        });
    }
});
