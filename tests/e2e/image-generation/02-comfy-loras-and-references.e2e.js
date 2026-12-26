// tests/e2e/image-generation/02-comfy-loras-and-references.e2e.js
//
// Consolidated ComfyUI dynamic LoRAs, workflow placeholder sync, connection
// profile binding, cross-provider reference protocols (Gemini / NovelAI V4.5 /
// ComfyUI), live conflict warnings, and illustration version/lock controls.

import http from 'node:http';
import zlib from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    openExtensionsDrawer,
    openInlineDrawer,
    selectCharacterByName,
    sendMessageAndAwaitReply,
} from '../_lib/page.js';
import {
    closeWorkbench,
    openExtensionSettingsCard,
    setExtensionSettingField,
    setExtensionSettingMaster,
} from '../_lib/ui-workbench.js';
import { ONE_PX_PNG_BASE64, startSdWebUiMock } from '../_lib/sdMock.js';
import { startComfyMock } from '../_lib/comfyMock.js';

const LORA_WORKFLOW = {
    3: {
        class_type: 'KSampler',
        inputs: {
            seed: '%seed%',
            steps: '%steps%',
            cfg: '%scale%',
            sampler_name: '%sampler%',
            scheduler: '%scheduler%',
            denoise: '%denoise%',
            model: ['10', 0],
            positive: ['6', 0],
            negative: ['7', 0],
            latent_image: ['5', 0],
        },
    },
    4: {
        class_type: 'CheckpointLoaderSimple',
        inputs: { ckpt_name: '%model%' },
    },
    5: {
        class_type: 'EmptyLatentImage',
        inputs: { width: '%width%', height: '%height%', batch_size: 1 },
    },
    6: {
        class_type: 'CLIPTextEncode',
        inputs: { text: '%prompt%', clip: ['10', 1] },
    },
    7: {
        class_type: 'CLIPTextEncode',
        inputs: { text: '%negative_prompt%', clip: ['10', 1] },
    },
    8: {
        class_type: 'VAEDecode',
        inputs: { samples: ['3', 0], vae: ['4', 2] },
    },
    9: {
        class_type: 'SaveImage',
        inputs: { images: ['8', 0], filename_prefix: 'lora-test' },
    },
    10: {
        class_type: 'LoraLoader',
        inputs: {
            lora_name: '%lora_name%',
            strength_model: '%lora_strength_model%',
            strength_clip: '%lora_strength_clip%',
            model: ['4', 0],
            clip: ['4', 1],
        },
    },
};

const REF_COMFY_WORKFLOW = {
    3: {
        class_type: 'KSampler',
        inputs: {
            seed: '%seed%',
            steps: '%steps%',
            cfg: '%scale%',
            sampler_name: '%sampler%',
            scheduler: '%scheduler%',
            denoise: '%denoise%',
            model: ['4', 0],
            positive: ['15', 0],
            negative: ['7', 0],
            latent_image: ['5', 0],
        },
    },
    4: {
        class_type: 'CheckpointLoaderSimple',
        inputs: { ckpt_name: '%model%' },
    },
    5: {
        class_type: 'EmptyLatentImage',
        inputs: { width: '%width%', height: '%height%', batch_size: 1 },
    },
    6: {
        class_type: 'CLIPTextEncode',
        inputs: { text: '%prompt%', clip: ['4', 1] },
    },
    7: {
        class_type: 'CLIPTextEncode',
        inputs: { text: '%negative_prompt%', clip: ['4', 1] },
    },
    8: {
        class_type: 'VAEDecode',
        inputs: { samples: ['3', 0], vae: ['4', 2] },
    },
    9: {
        class_type: 'SaveImage',
        inputs: { images: ['8', 0], filename_prefix: 'ref-test' },
    },
    11: {
        class_type: 'LoadImage',
        inputs: { image: '%ref_image_1%' },
    },
    12: {
        class_type: 'LoadImage',
        inputs: { image: '%ref_image_2%' },
    },
    13: {
        class_type: 'ImageBatch',
        inputs: { image1: ['11', 0], image2: ['12', 0] },
    },
    14: {
        class_type: 'VAEEncode',
        inputs: { pixels: ['13', 0], vae: ['4', 2] },
    },
    15: {
        class_type: 'ReferenceLatent',
        inputs: { conditioning: ['6', 0], latent: ['14', 0] },
    },
};

const PLAIN_COMFY_WORKFLOW = {
    3: {
        class_type: 'KSampler',
        inputs: {
            seed: '%seed%',
            steps: '%steps%',
            cfg: '%scale%',
            sampler_name: '%sampler%',
            scheduler: '%scheduler%',
            denoise: '%denoise%',
            model: ['4', 0],
            positive: ['6', 0],
            negative: ['7', 0],
            latent_image: ['5', 0],
        },
    },
    4: {
        class_type: 'CheckpointLoaderSimple',
        inputs: { ckpt_name: '%model%' },
    },
    5: {
        class_type: 'EmptyLatentImage',
        inputs: { width: '%width%', height: '%height%', batch_size: 1 },
    },
    6: {
        class_type: 'CLIPTextEncode',
        inputs: { text: '%prompt%', clip: ['4', 1] },
    },
    7: {
        class_type: 'CLIPTextEncode',
        inputs: { text: '%negative_prompt%', clip: ['4', 1] },
    },
    8: {
        class_type: 'VAEDecode',
        inputs: { samples: ['3', 0], vae: ['4', 2] },
    },
    9: {
        class_type: 'SaveImage',
        inputs: { images: ['8', 0], filename_prefix: 'plain-test' },
    },
};

function writeLoraWorkflow(dataRoot) {
    const workflowPath = resolve(dataRoot, 'default-user/user/workflows/LoraTest.json');
    mkdirSync(dirname(workflowPath), { recursive: true });
    writeFileSync(workflowPath, JSON.stringify(LORA_WORKFLOW, null, 4));

    const plainWorkflow = structuredClone(LORA_WORKFLOW);
    delete plainWorkflow[10];
    plainWorkflow[3].inputs.model = ['4', 0];
    plainWorkflow[6].inputs.clip = ['4', 1];
    plainWorkflow[7].inputs.clip = ['4', 1];
    writeFileSync(
        resolve(dataRoot, 'default-user/user/workflows/PlainTest.json'),
        JSON.stringify(plainWorkflow, null, 4),
    );

    const literalWorkflow = structuredClone(LORA_WORKFLOW);
    literalWorkflow[10].inputs.strength_model = 0.7;
    literalWorkflow[10].inputs.strength_clip = 0.6;
    writeFileSync(
        resolve(dataRoot, 'default-user/user/workflows/LiteralTest.json'),
        JSON.stringify(literalWorkflow, null, 4),
    );
}

function createSingleFileZipBuffer(filename, data) {
    const nameBuf = Buffer.from(filename, 'utf8');
    const crc = zlib.crc32(data) >>> 0;
    const size = data.length;

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(0, 42);
    nameBuf.copy(centralHeader, 46);

    const cdOffset = localHeader.length + size;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralHeader.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([localHeader, data, centralHeader, eocd]);
}

async function startGeminiImageMock() {
    const requests = [];
    const httpServer = http.createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        if (req.method === 'GET' && pathname.endsWith('/models')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                models: [{ name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] }],
            }));
            return;
        }
        let parsed = {};
        try { parsed = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
        requests.push({
            url: req.url,
            method: req.method,
            headers: { ...req.headers },
            body: parsed,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
            candidates: [{
                content: {
                    parts: [{
                        inlineData: {
                            mimeType: 'image/png',
                            data: ONE_PX_PNG_BASE64,
                        },
                    }],
                },
            }],
        }));
    });
    await new Promise(r => httpServer.listen(0, '127.0.0.1', r));
    return {
        baseURL: `http://127.0.0.1:${httpServer.address().port}`,
        requests,
        stop: () => new Promise(r => httpServer.close(() => r())),
    };
}

async function startNovelImageMock() {
    const encodeVibeRequests = [];
    const generateRequests = [];
    const zipBuffer = createSingleFileZipBuffer('image_0.png', Buffer.from(ONE_PX_PNG_BASE64, 'base64'));
    const httpServer = http.createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        let parsed = {};
        try { parsed = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;

        if (pathname === '/ai/encode-vibe' && req.method === 'POST') {
            encodeVibeRequests.push({ headers: { ...req.headers }, body: parsed });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ encoding: 'vibe-encoded-blob-e2e' }));
            return;
        }
        if (pathname === '/ai/generate-image' && req.method === 'POST') {
            generateRequests.push({ headers: { ...req.headers }, body: parsed });
            res.writeHead(200, { 'content-type': 'application/zip' });
            res.end(zipBuffer);
            return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
    });
    await new Promise(r => httpServer.listen(0, '127.0.0.1', r));
    return {
        baseURL: `http://127.0.0.1:${httpServer.address().port}`,
        encodeVibeRequests,
        generateRequests,
        stop: () => new Promise(r => httpServer.close(() => r())),
    };
}

function seedConnectionAndReferenceFixtures({ dataRoot, mockBaseURL, geminiBaseURL }) {
    const userDir = resolve(dataRoot, 'default-user');
    const pngBytes = Buffer.from(ONE_PX_PNG_BASE64, 'base64');

    const refImagePath = resolve(userDir, 'user/images/_references/e2e_char_ref.png');
    mkdirSync(dirname(refImagePath), { recursive: true });
    writeFileSync(refImagePath, pngBytes);

    const styleUploadPath = resolve(dataRoot, 'e2e_upload_style.png');
    writeFileSync(styleUploadPath, pngBytes);

    const workflowPath = resolve(userDir, 'user/workflows/RefTest.json');
    mkdirSync(dirname(workflowPath), { recursive: true });
    writeFileSync(workflowPath, JSON.stringify(REF_COMFY_WORKFLOW, null, 4));

    const plainWorkflowPath = resolve(userDir, 'user/workflows/PlainTextOnly.json');
    writeFileSync(plainWorkflowPath, JSON.stringify(PLAIN_COMFY_WORKFLOW, null, 4));

    const secretsPath = resolve(userDir, 'secrets.json');
    writeFileSync(secretsPath, JSON.stringify({
        _migrated: true,
        api_key_makersuite: [
            { id: 'sec-global-google', value: 'global-key-must-never-leak', label: 'Global', active: true },
            { id: 'sec-gemini-profile', value: 'profile-key-gemini-ok', label: 'GeminiProfile', active: false },
            { id: 'sec-deletable', value: 'deletable-key', label: 'TempProfile', active: false },
        ],
        api_key_novel: [
            { id: 'sec-novel', value: 'novel-token-e2e', label: 'NovelKey', active: true },
        ],
        api_key_custom: [
            { id: 'sec-chat-mock', value: 'chat-mock-key', label: 'ChatMock', active: true },
        ],
    }, null, 4));

    const settingsPath = resolve(userDir, 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.extension_settings = settings.extension_settings || {};
    settings.extension_settings.connectionManager = {
        selectedProfile: null,
        profiles: [
            {
                id: 'prof-chat-mock',
                mode: 'cc',
                name: 'e2e-chat-mock',
                api: 'custom',
                'api-url': mockBaseURL,
                'secret-id': 'sec-chat-mock',
                model: 'mock-gpt-4o',
            },
            {
                id: 'prof-gemini-valid',
                mode: 'cc',
                name: 'e2e-gemini-profile',
                api: 'makersuite',
                'base-url': geminiBaseURL,
                'secret-id': 'sec-gemini-profile',
                model: 'gemini-2.5-flash-image',
            },
            {
                id: 'prof-gemini-temp',
                mode: 'cc',
                name: 'e2e-deletable-profile',
                api: 'makersuite',
                'base-url': geminiBaseURL,
                'secret-id': 'sec-deletable',
                model: 'gemini-2.5-flash-image',
            },
        ],
    };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 4));
    return { styleUploadPath };
}

async function openSdSettings(page) {
    await openExtensionsDrawer(page);
    await openInlineDrawer(page, 'sd_container');
}

async function sendImagine(page, command) {
    await closeAnyOpenTopSettingsDrawer(page);
    const textarea = page.locator('#send_textarea');
    await textarea.fill(command);
    await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
    await page.locator('#send_but').click();
}

function loraNodes(graph) {
    return Object.entries(graph).filter(([, node]) => node.class_type === 'LoraLoader' || node.class_type === 'LoraLoaderModelOnly');
}

test.describe.serial('ComfyUI dynamic LoRAs and workflow placeholder preset sync', () => {
    let scope, server, mock, sdMock, comfy;

    async function connectChatCompletion(page) {
        await page.locator('#sys-settings-button > .drawer-toggle').click();
        await page.locator('#api_button_openai').click();
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
        await closeAnyOpenTopSettingsDrawer(page);
    }

    async function configureComfy(page) {
        await openSdSettings(page);
        await page.locator('#sd_source').selectOption('comfy');
        await page.locator('#sd_comfy_type').selectOption('standard');
        await page.locator('#sd_comfy_url').fill(comfy.baseURL);
        await page.locator('#sd_comfy_validate').click();
        await expect(page.locator('#sd_model option').first()).toBeAttached({ timeout: 15_000 });
        const workflowOption = page.locator('#sd_comfy_workflow option[value="LoraTest.json"]');
        await expect(workflowOption).toBeAttached({ timeout: 15_000 });
        await page.locator('#sd_comfy_workflow').selectOption('LoraTest.json');
    }

    async function openStudio(page) {
        await closeAnyOpenTopSettingsDrawer(page);
        await page.locator('#extensionsMenuButton').click();
        await page.locator('#sd_illustration_open_studio').click();
        await expect(page.locator('.wbench .wb-win:not([hidden]) [data-sd-view="studio"]')).toBeVisible({ timeout: 10_000 });
    }

    function studioImages(page) {
        return page.evaluate(async () => {
            const res = await window.Luker.getContext().getGlobalState('sd_studio_sessions');
            const bucket = res?.state?.sessions || {};
            return Object.values(bucket).flatMap(session => session.images || []);
        });
    }

    async function imagineWorkflowPayload(page, command) {
        const chatLength = await page.evaluate(() => window.Luker.getContext().chat.length);
        const requestPromise = page.waitForRequest(
            request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/sd/comfy/generate',
            { timeout: 120_000 },
        );
        await sendImagine(page, command);
        const request = await requestPromise;
        await page.waitForFunction(
            length => window.Luker.getContext().chat.length > length,
            chatLength,
            { timeout: 120_000 },
        );
        return request.postDataJSON();
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'image-generation-02-loras' });
        comfy = await startComfyMock();
        comfy.setLoras(['lora_a.safetensors']);
        sdMock = await startSdWebUiMock();
        mock = await startMockLLM({ scriptedReplies: ['*Ash keeps the lantern trimmed and waits.*'] });
        server = await startServer({ scope, batchKey: 'image-illustration', scenarioId: '02-loras' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, api: 'custom' });
        writeLoraWorkflow(server.dataRoot);
    });

    test.afterAll(async () => {
        await mock?.stop();
        await sdMock?.stop();
        await comfy?.stop();
        await scope?.dispose();
    });

    test('applies, clears and rejects LoRA selections through /imagine', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await connectChatCompletion(page);
        await configureComfy(page);

        const enabledPayload = await imagineWorkflowPayload(page, '/imagine loras=lora_a.safetensors:0.8 a cat');
        expect(typeof enabledPayload.prompt).toBe('string');
        const enabledGraph = JSON.parse(enabledPayload.prompt).prompt;

        const templates = loraNodes(enabledGraph).filter(([, node]) => node.inputs.lora_name === '%lora_name%');
        expect(templates).toHaveLength(0);
        const selected = loraNodes(enabledGraph).filter(([, node]) => node.inputs.lora_name === 'lora_a.safetensors');
        expect(selected).toHaveLength(1);
        const [selectedId, selectedNode] = selected[0];
        expect(selectedNode.inputs.strength_model).toBe(0.8);
        expect(selectedNode.inputs.strength_clip).toBe(0.8);
        expect(enabledGraph['3'].inputs.model).toEqual([selectedId, 0]);
        expect(enabledGraph['6'].inputs.clip).toEqual([selectedId, 1]);
        expect(enabledGraph['7'].inputs.clip).toEqual([selectedId, 1]);

        const recorded = comfy.requests.at(-1);
        expect(recorded.prompt).toEqual(enabledGraph);

        const clearedPayload = await imagineWorkflowPayload(page, '/imagine a cat');
        const clearedGraph = JSON.parse(clearedPayload.prompt).prompt;
        expect(loraNodes(clearedGraph)).toHaveLength(0);
        expect(clearedGraph['3'].inputs.model).toEqual(['4', 0]);
        expect(clearedGraph['6'].inputs.clip).toEqual(['4', 1]);
        expect(clearedGraph['7'].inputs.clip).toEqual(['4', 1]);

        const promptCount = comfy.requests.length;
        await sendImagine(page, '/imagine loras=missing.safetensors a cat');
        await expect(page.locator('#toast-container .toast', { hasText: 'missing.safetensors' })).toBeVisible({ timeout: 10_000 });
        expect(comfy.requests).toHaveLength(promptCount);

        await openSdSettings(page);
        await page.locator('#sd_comfy_workflow').selectOption('LiteralTest.json');
        const literalPayload = await imagineWorkflowPayload(page, '/imagine loras=lora_a.safetensors a cat');
        const literalGraph = JSON.parse(literalPayload.prompt).prompt;
        const literalNodes = loraNodes(literalGraph).filter(([, node]) => node.inputs.lora_name === 'lora_a.safetensors');
        expect(literalNodes).toHaveLength(1);
        const [literalId, literalNode] = literalNodes[0];
        expect(literalNode.inputs.strength_model).toBe(0.7);
        expect(literalNode.inputs.strength_clip).toBe(0.6);
        expect(literalGraph['3'].inputs.model).toEqual([literalId, 0]);
        expect(literalGraph['6'].inputs.clip).toEqual([literalId, 1]);

        await openSdSettings(page);
        await page.locator('#sd_comfy_workflow').selectOption('PlainTest.json');
        const plainPayload = await imagineWorkflowPayload(page, '/imagine a cat');
        const plainGraph = JSON.parse(plainPayload.prompt).prompt;
        expect(loraNodes(plainGraph)).toHaveLength(0);
        expect(plainGraph['3'].inputs.model).toEqual(['4', 0]);
        expect(plainGraph['6'].inputs.clip).toEqual(['4', 1]);

        await openSdSettings(page);
        await page.locator('#sd_source').selectOption('auto');
        await page.locator('#sd_auto_url').fill(sdMock.baseURL);
        await page.locator('#sd_auto_validate').click();
        await expect(page.locator('#sd_model option').first()).toBeAttached({ timeout: 15_000 });

        const txt2imgCount = sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img').length;
        await sendImagine(page, '/imagine loras=lora_a.safetensors a cat');
        await expect(page.locator('#toast-container .toast', {
            hasText: 'Dynamic LoRA is only available for the standard ComfyUI server type.',
        })).toBeVisible({ timeout: 10_000 });
        expect(sdMock.requests.filter(request => request.url === '/sdapi/v1/txt2img')).toHaveLength(txt2imgCount);
    });

    test('studio LoRAs: carries the selected LoRA into the record and drops it on regeneration', async ({ page }) => {
        comfy.setLoras(['lora_a.safetensors']);
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await connectChatCompletion(page);
        await configureComfy(page);
        await closeAnyOpenTopSettingsDrawer(page);
        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, true);
        await closeWorkbench(page);

        mock.scriptToolCall({
            name: 'generate_image',
            arguments: {
                prompt: '1girl, lighthouse',
                loras: [{ name: 'lora_a.safetensors', weight: 0.8 }],
            },
        });
        const promptCount = comfy.requests.length;

        await openStudio(page);
        await page.locator('[data-sd-role="studio-input"]').fill('A lighthouse at dusk');
        await page.locator('[data-sd-role="studio-send"]').click();

        await expect.poll(
            () => mock.requests.filter(request => Array.isArray(request.body?.tools)).length,
            { timeout: 30_000 },
        ).toBeGreaterThan(0);
        const studioTools = mock.requests.filter(request => Array.isArray(request.body?.tools)).at(-1).body.tools;
        const generateTool = studioTools.find(tool => tool.function.name === 'generate_image');
        const lorasProperty = generateTool.function.parameters.properties.loras;
        expect(lorasProperty?.items?.properties?.name?.enum).toEqual(['lora_a.safetensors']);
        expect(lorasProperty?.items?.properties?.weight).toBeTruthy();

        const studioRoot = page.locator('.wbench .wb-win:not([hidden]) [data-sd-view="studio"]');
        const imageCard = studioRoot.locator('[data-studio-image-id]').first();
        await expect(imageCard).toBeVisible({ timeout: 60_000 });
        await expect.poll(() => comfy.requests.length).toBeGreaterThan(promptCount);
        const generatedGraph = comfy.requests.at(-1).prompt;
        const applied = loraNodes(generatedGraph).filter(([, node]) => node.inputs.lora_name === 'lora_a.safetensors');
        expect(applied).toHaveLength(1);
        expect(applied[0][1].inputs.strength_model).toBe(0.8);
        expect(generatedGraph['3'].inputs.model).toEqual([applied[0][0], 0]);

        const recordedImages = await studioImages(page);
        expect(recordedImages).toHaveLength(1);
        expect(recordedImages[0].prompt).toBe('1girl, lighthouse');
        expect(recordedImages[0].loras).toEqual([{ name: 'lora_a.safetensors', weight: 0.8 }]);

        await page.locator('.wbench .wb-titlebar .lw-ibtn.is-close').click();
        await expect(page.locator('.wbench .wb-win')).toBeHidden({ timeout: 10_000 });
        const stateFile = resolve(server.dataRoot, 'default-user', 'states', 'sd_studio_sessions.json');
        await expect.poll(() => {
            try {
                const stored = JSON.parse(readFileSync(stateFile, 'utf8'));
                const sessions = Object.values(stored.sessions || {});
                return sessions.some(session => (session.images || []).some(image => image.loras?.length === 1));
            } catch {
                return false;
            }
        }, { timeout: 15_000 }).toBe(true);

        comfy.setLoras(['lora_b.safetensors']);
        await openSdSettings(page);
        const validateLoras = page.waitForResponse(
            response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/sd/comfy/loras',
        );
        await page.locator('#sd_comfy_validate').click();
        expect((await validateLoras).ok()).toBe(true);
        await expect(page.locator('#sd_comfy_workflow')).toHaveValue('LoraTest.json');
        await openStudio(page);
        await expect(studioRoot.locator('[data-studio-image-id]')).toHaveCount(1);

        const regenerateCount = comfy.requests.length;
        await studioRoot.locator('[data-studio-action="regenerate"]').click();
        await expect(page.locator('#toast-container .toast', {
            hasText: 'Some LoRAs are unavailable and were skipped: lora_a.safetensors',
        })).toHaveCount(1);
        await expect.poll(() => comfy.requests.length, { timeout: 60_000 }).toBeGreaterThan(regenerateCount);
        const regeneratedGraph = comfy.requests.at(-1).prompt;
        expect(loraNodes(regeneratedGraph)).toHaveLength(0);
        expect(regeneratedGraph['3'].inputs.model).toEqual(['4', 0]);

        await expect.poll(async () => (await studioImages(page)).length, { timeout: 15_000 }).toBe(2);
        const replayImages = await studioImages(page);
        expect(replayImages[1].prompt).toBe('1girl, lighthouse');
        expect(replayImages[1].loras).toEqual([]);

        await studioRoot.locator('[data-studio-image-id]').nth(1).click();
        const requestPaths = [];
        const collectRequestPath = request => requestPaths.push(new URL(request.url()).pathname);
        page.on('request', collectRequestPath);
        const plainCount = comfy.requests.length;
        await studioRoot.locator('[data-studio-action="regenerate"]').click();
        await expect.poll(() => comfy.requests.length, { timeout: 60_000 }).toBeGreaterThan(plainCount);
        page.off('request', collectRequestPath);
        const catalogReads = requestPaths.filter(path => path === '/api/sd/comfy/workflow' || path === '/api/sd/comfy/loras');
        expect(catalogReads).toEqual(['/api/sd/comfy/workflow']);
        await expect.poll(async () => (await studioImages(page)).length, { timeout: 15_000 }).toBe(3);
        expect((await studioImages(page))[2].loras).toEqual([]);
    });

    test('automatic illustration LoRAs: carries model selection into record and drops it on regeneration', async ({ page }) => {
        comfy.setLoras(['lora_a.safetensors']);

        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await configureComfy(page);
        await page.evaluate(() => document.querySelector('#api_button_openai').click());
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });

        mock.scriptCompletion(({ toolNames }) => {
            if (toolNames.includes('add_image_prompt')) {
                return {
                    tool: 'add_image_prompt',
                    arguments: {
                        prompt: '1girl, brass spyglass',
                        insert_after: 'spyglass',
                        insert_before: 'on the chart',
                        loras: [{ name: 'lora_a.safetensors', weight: 0.8 }],
                    },
                };
            }
            return { text: '*Ash sets the brass spyglass on the chart and studies the reef.*' };
        });

        await closeAnyOpenTopSettingsDrawer(page);
        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, true);
        await setExtensionSettingField(sdCard, 'autoGenerate', true);
        await closeWorkbench(page);

        const promptCount = comfy.requests.length;
        await sendMessageAndAwaitReply(page, 'Show me the chart.');
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return Array.isArray(message?.extra?.illustrations) && message.extra.illustrations.length > 0;
        }, null, { timeout: 60_000 });

        const illustration = await page.evaluate(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return {
                mes: String(message?.mes || ''),
                records: message.extra.illustrations,
            };
        });
        expect(illustration.records).toHaveLength(1);
        const original = illustration.records[0];
        expect(original.prompt).toBe('1girl, brass spyglass');
        expect(original.loras).toEqual([{ name: 'lora_a.safetensors', weight: 0.8 }]);
        expect(illustration.mes).toContain(`data-illustration-id="${original.id}"`);
        expect(illustration.mes).toContain('/user/images/');

        await expect.poll(() => comfy.requests.length, { timeout: 60_000 }).toBeGreaterThan(promptCount);
        const generatedGraph = comfy.requests.at(-1).prompt;
        const appliedNodes = loraNodes(generatedGraph);
        expect(appliedNodes).toHaveLength(1);
        const [appliedId, appliedNode] = appliedNodes[0];
        expect(appliedNode.inputs.lora_name).toBe('lora_a.safetensors');
        expect(appliedNode.inputs.strength_model).toBe(0.8);
        expect(appliedNode.inputs.strength_clip).toBe(0.8);
        expect(appliedNode.inputs.model).toEqual(['4', 0]);
        expect(appliedNode.inputs.clip).toEqual(['4', 1]);
        expect(generatedGraph['3'].inputs.model).toEqual([appliedId, 0]);
        expect(generatedGraph['6'].inputs.clip).toEqual([appliedId, 1]);
        expect(generatedGraph['7'].inputs.clip).toEqual([appliedId, 1]);
        expect(generatedGraph['10']).toBeUndefined();

        comfy.setLoras(['lora_b.safetensors']);
        await openSdSettings(page);
        const validateLoras = page.waitForResponse(
            response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/sd/comfy/loras',
        );
        await page.locator('#sd_comfy_validate').click();
        expect((await validateLoras).ok()).toBe(true);
        await closeAnyOpenTopSettingsDrawer(page);

        const regenerateCount = comfy.requests.length;
        await page.locator('.mes_text img[data-illustration-id]').last().click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await page.locator('#sd_illustration_action_regenerate').click();
        await expect(page.locator('#toast-container .toast', { hasText: 'lora_a.safetensors' })).toBeVisible({ timeout: 10_000 });
        await expect(page.locator('#toast-container .toast', { hasText: 'lora_b.safetensors' })).toHaveCount(0);

        await expect.poll(() => comfy.requests.length, { timeout: 60_000 }).toBeGreaterThan(regenerateCount);
        const replayGraph = comfy.requests.at(-1).prompt;
        expect(loraNodes(replayGraph)).toHaveLength(0);
        expect(replayGraph['3'].inputs.model).toEqual(['4', 0]);
        expect(replayGraph['6'].inputs.clip).toEqual(['4', 1]);
        expect(replayGraph['7'].inputs.clip).toEqual(['4', 1]);

        await expect.poll(() => page.evaluate(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return (message?.extra?.illustrations || []).length;
        }), { timeout: 15_000 }).toBe(2);
        const replayRecords = await page.evaluate(() => window.Luker.getContext().chat.at(-1).extra.illustrations);
        expect(replayRecords[1].parentId).toBe(original.id);
        expect(replayRecords[1].prompt).toBe('1girl, brass spyglass');
        expect(replayRecords[1].loras).toEqual([]);
    });

    test('workflow placeholder preset sync writes workflow editor placeholder edits into the current preset', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await connectChatCompletion(page);
        await configureComfy(page);
        await openSdSettings(page);

        const editor = page.locator('dialog.popup[open]', { has: page.locator('#sd_comfy_workflow_editor_workflow') });
        await page.locator('#sd_comfy_open_workflow_editor').click();
        await expect(editor).toBeVisible({ timeout: 15_000 });

        const readPresetPlaceholders = () => page.evaluate(() => {
            const bucket = window.Luker.getContext().extensionSettings.sd.generationPresets;
            const preset = bucket.presets.find(entry => entry.id === bucket.currentId);
            return preset?.config?.comfy_placeholders ?? [];
        });

        await editor.locator('#sd_comfy_workflow_editor_placeholder_add').click();
        const item = editor.locator('#sd_comfy_workflow_editor_placeholder_list_custom > li').last();
        await item.locator('.sd_comfy_workflow_editor_custom_find').fill('e2e_marker');
        await item.locator('.sd_comfy_workflow_editor_custom_replace').fill('e2e_value');
        await expect.poll(readPresetPlaceholders, { timeout: 15_000 })
            .toContainEqual({ find: 'e2e_marker', replace: 'e2e_value' });

        await item.locator('.sd_comfy_workflow_editor_custom_remove').click();
        await expect.poll(
            async () => (await readPresetPlaceholders()).some(entry => entry?.find === 'e2e_marker'),
            { timeout: 15_000 },
        ).toBe(false);

        await editor.locator('.popup-button-cancel').click();
        await editor.waitFor({ state: 'detached' });
    });
});

test.describe.serial('Connection binding, reference protocols, and illustration version controls', () => {
    let scope, server, mock, sdMock, comfy, geminiMock, novelMock, styleUploadPath;
    let rerunCounter = 0;

    async function connectChatCompletion(page) {
        await page.locator('#sys-settings-button > .drawer-toggle').click();
        await page.locator('#chat_completion_source').selectOption('custom');
        await page.locator('#custom_api_url_text').fill(mock.baseURL);
        await page.locator('#api_button_openai').click();
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
        await closeAnyOpenTopSettingsDrawer(page);
    }

    async function runImagineAndWaitForChatMessage(page, command) {
        const beforeLen = await page.evaluate(() => window.Luker.getContext().chat.length);
        await sendImagine(page, command);
        await page.waitForFunction(
            len => window.Luker.getContext().chat.length > len,
            beforeLen,
            { timeout: 60_000 },
        );
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'image-generation-03-connections-and-references' });
        sdMock = await startSdWebUiMock();
        comfy = await startComfyMock();
        geminiMock = await startGeminiImageMock();
        novelMock = await startNovelImageMock();
        mock = await startMockLLM();
        mock.scriptCompletion(({ toolNames, userMessages }) => {
            if (toolNames.includes('add_image_prompt')) {
                const callIdx = ++rerunCounter;
                return {
                    toolCalls: [
                        {
                            name: 'add_image_prompt',
                            arguments: {
                                prompt: `1girl, brass compass, run ${callIdx}`,
                                insert_after: 'brass compass',
                                insert_before: 'on the oak desk',
                            },
                        },
                        {
                            name: 'add_image_prompt',
                            arguments: {
                                prompt: `1girl, silver astrolabe, run ${callIdx}`,
                                insert_after: 'silver astrolabe',
                                insert_before: 'beside the candle',
                            },
                        },
                    ],
                };
            }
            if (userMessages.some(text => text.includes('Show both instruments'))) {
                return {
                    text: '*Ash places the brass compass on the oak desk, then aligns the silver astrolabe beside the candle.*',
                };
            }
            return { text: '*Ash nods quietly.*' };
        });

        server = await startServer({ scope, batchKey: 'image-illustration', scenarioId: '03-connections-and-references' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        ({ styleUploadPath } = seedConnectionAndReferenceFixtures({
            dataRoot: server.dataRoot,
            mockBaseURL: mock.baseURL,
            geminiBaseURL: geminiMock.baseURL,
        }));
    });

    test.afterAll(async () => {
        await mock?.stop();
        await sdMock?.stop();
        await comfy?.stop();
        await geminiMock?.stop();
        await novelMock?.stop();
        await scope?.dispose();
    });

    test('binds connection profiles with fail-fast missing-profile error and routes references across Gemini, NovelAI V4.5, and ComfyUI', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await connectChatCompletion(page);

        await openSdSettings(page);
        await page.locator('#sd_source').selectOption('google');
        await page.locator('#sd_model').selectOption('gemini-2.5-flash-image');
        await page.locator('#sd_connection_profile').selectOption('e2e-deletable-profile');
        await expect(page.locator('#sd_direct_api_key_row')).toBeHidden();

        await closeAnyOpenTopSettingsDrawer(page);
        await page.locator('#sys-settings-button > .drawer-toggle').click();
        await page.locator('#connection_profiles').selectOption({ label: 'e2e-deletable-profile' });
        await expect(page.locator('#connection_profile_spinner')).toHaveClass(/hidden/, { timeout: 15_000 });
        await page.locator('#delete_connection_profile').click();
        const confirmDelete = page.locator('dialog.popup[open]').last();
        await confirmDelete.locator('.popup-button-ok').click();
        await confirmDelete.waitFor({ state: 'detached' });
        await expect(page.locator('#connection_profile_spinner')).toHaveClass(/hidden/, { timeout: 15_000 });

        await page.locator('#chat_completion_source').selectOption('custom');
        await page.locator('#custom_api_url_text').fill(mock.baseURL);
        await page.locator('#api_button_openai').click();
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
        await closeAnyOpenTopSettingsDrawer(page);

        const geminiCountBeforeMissing = geminiMock.requests.length;
        await sendImagine(page, '/imagine a lone watchtower');
        await expect(page.locator('#toast-container .toast', {
            hasText: 'e2e-deletable-profile',
        })).toBeVisible({ timeout: 10_000 });
        expect(geminiMock.requests).toHaveLength(geminiCountBeforeMissing);

        await openSdSettings(page);
        await expect(page.locator('#sd_connection_profile option[value="e2e-deletable-profile"]')).toContainText('(missing)');
        await page.locator('#sd_connection_profile').selectOption('e2e-gemini-profile');

        await runImagineAndWaitForChatMessage(
            page,
            '/imagine ref=/user/images/_references/e2e_char_ref.png ratio=16:9 silver knight on cliff',
        );

        expect(geminiMock.requests.length).toBeGreaterThan(geminiCountBeforeMissing);
        const geminiReq = geminiMock.requests.at(-1);
        expect(geminiReq.url).toContain('/models/gemini-2.5-flash-image:generateContent');
        expect(geminiReq.headers['x-goog-api-key']).toBe('profile-key-gemini-ok');
        expect(geminiReq.body.generationConfig?.imageConfig?.aspectRatio).toBe('16:9');
        const parts = geminiReq.body.contents?.[0]?.parts || [];
        expect(parts[0]).toEqual({ text: '[Character reference]' });
        expect(parts[1]?.inlineData?.mimeType).toBe('image/png');
        expect(parts[1]?.inlineData?.data).toBe(ONE_PX_PNG_BASE64);
        expect(parts.at(-1)?.text).toContain('silver knight on cliff');

        await openSdSettings(page);
        await page.locator('#sd_source').selectOption('novel');
        await page.locator('#sd_model').selectOption('nai-diffusion-4-5-full');
        await page.locator('#sd_novel_url').fill(novelMock.baseURL);
        await page.locator('#sd_style_ref_file').setInputFiles(styleUploadPath);
        await expect(page.locator('#sd_style_ref_list > div')).toHaveCount(1, { timeout: 15_000 });
        await expect(page.locator('#sd_style_references_enabled')).toBeChecked();

        await page.locator('#sd_style_references_enabled').uncheck();
        await expect(page.locator('#sd_style_ref_list > div')).toHaveCount(1);
        await expect(page.locator('#sd_style_ref_list')).toHaveClass(/is-disabled/);

        await runImagineAndWaitForChatMessage(
            page,
            '/imagine ref=/user/images/_references/e2e_char_ref.png ratio=2:3 style disabled check',
        );
        expect(novelMock.encodeVibeRequests).toHaveLength(0);
        expect(novelMock.generateRequests).toHaveLength(1);
        expect(novelMock.generateRequests[0].body.parameters.reference_image_multiple).toEqual([]);

        await openSdSettings(page);
        await page.locator('#sd_style_references_enabled').check();
        await expect(page.locator('#sd_style_ref_list')).not.toHaveClass(/is-disabled/);

        await runImagineAndWaitForChatMessage(
            page,
            '/imagine ref=/user/images/_references/e2e_char_ref.png ratio=2:3 portrait under moonlight',
        );

        expect(novelMock.encodeVibeRequests).toHaveLength(1);
        expect(novelMock.generateRequests).toHaveLength(2);
        const novelParams = novelMock.generateRequests[1].body.parameters;
        expect(novelParams.director_reference_images).toHaveLength(1);
        expect(typeof novelParams.director_reference_images[0]).toBe('string');
        expect(novelParams.director_reference_images[0].length).toBeGreaterThan(20);
        expect(novelParams.reference_image_multiple).toEqual(['vibe-encoded-blob-e2e']);
        expect(novelParams.sm).toBe(false);
        expect(novelParams.sm_dyn).toBe(false);

        await runImagineAndWaitForChatMessage(
            page,
            '/imagine ref=/user/images/_references/e2e_char_ref.png ratio=2:3 second portrait',
        );
        expect(novelMock.encodeVibeRequests).toHaveLength(1);
        expect(novelMock.generateRequests).toHaveLength(3);

        await openSdSettings(page);
        await page.locator('#sd_style_ref_list > div .menu_button').first().click();
        await expect(page.locator('#sd_style_ref_list > div')).toHaveCount(0);
        await page.locator('#sd_style_references_enabled').uncheck();

        await page.locator('#sd_source').selectOption('comfy');
        await page.locator('#sd_comfy_type').selectOption('standard');
        await page.locator('#sd_comfy_url').fill(comfy.baseURL);
        await page.locator('#sd_comfy_validate').click();
        await expect(page.locator('#sd_model option').first()).toBeAttached({ timeout: 15_000 });
        await expect(page.locator('#sd_comfy_workflow option[value="RefTest.json"]')).toBeAttached({ timeout: 15_000 });
        await page.locator('#sd_comfy_workflow').selectOption('RefTest.json');

        const comfyUploadsBefore = comfy.uploads.length;
        await runImagineAndWaitForChatMessage(
            page,
            '/imagine ref=/user/images/_references/e2e_char_ref.png castle courtyard',
        );

        expect(comfy.uploads).toHaveLength(comfyUploadsBefore + 1);
        const uploadedEntry = comfy.uploads.at(-1);
        const comfyGraph = comfy.requests.at(-1).prompt;
        expect(comfyGraph['11']?.inputs?.image).toBe(uploadedEntry.returnedName);
        expect(comfyGraph['12']).toBeUndefined();
        expect(comfyGraph['13']).toBeUndefined();
        expect(comfyGraph['14']?.inputs?.pixels).toEqual(['11', 0]);
    });

    test('exercises preset reference switches and live configuration conflict warnings across workflow and source changes', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await openSdSettings(page);

        const charEnabled = page.locator('#sd_character_reference_enabled');
        const charModeRow = page.locator('#sd_character_reference_mode_row');
        const charMode = page.locator('#sd_character_reference_mode');
        const img2imgEnabled = page.locator('#sd_img2img_enabled');
        const styleEnabled = page.locator('#sd_style_references_enabled');
        const warningsBox = page.locator('#sd_reference_warnings');

        await expect(charEnabled).not.toBeChecked();
        await expect(charModeRow).toBeHidden();
        await expect(img2imgEnabled).not.toBeChecked();
        await expect(styleEnabled).not.toBeChecked();
        await expect(warningsBox).toBeHidden();

        await page.locator('#sd_source').selectOption('comfy');
        await page.locator('#sd_comfy_type').selectOption('standard');
        await page.locator('#sd_comfy_url').fill(comfy.baseURL);
        await page.locator('#sd_comfy_validate').click();
        await expect(page.locator('#sd_comfy_workflow option[value="PlainTextOnly.json"]')).toBeAttached({ timeout: 15_000 });
        await page.locator('#sd_comfy_workflow').selectOption('PlainTextOnly.json');

        await charEnabled.check();
        await expect(charModeRow).toBeVisible();
        await expect(charMode).toHaveValue('text_only');
        await expect(warningsBox).toBeHidden();

        await charMode.selectOption('text_and_image');
        await expect(warningsBox).toBeVisible();
        await expect(warningsBox.locator('[data-warning-code="comfy_missing_ref_slots"]')).toBeVisible();
        await expect(warningsBox).toContainText('%ref_image%');

        await charMode.selectOption('text_only');
        await expect(warningsBox).toBeHidden();

        await img2imgEnabled.check();
        await expect(warningsBox).toBeVisible();
        await expect(warningsBox.locator('[data-warning-code="comfy_missing_ref_slots"]')).toBeVisible();

        await page.locator('#sd_comfy_workflow').selectOption('RefTest.json');
        await expect(warningsBox).toBeHidden();

        await page.locator('#sd_source').selectOption('auto');
        await charMode.selectOption('image_only');
        await expect(warningsBox).toBeVisible();
        await expect(warningsBox.locator('[data-warning-code="webui_source_only"]')).toBeVisible();
        await charMode.selectOption('text_only');
        await expect(warningsBox).toBeHidden();

        await page.locator('#sd_source').selectOption('comfy');
        await page.locator('#sd_comfy_workflow').selectOption('RefTest.json');
        await charMode.selectOption('text_and_image');
        await img2imgEnabled.check();
        await styleEnabled.check();

        await page.locator('#sd_generation_preset_new').click();
        const presetDialog = page.locator('dialog.popup[open]').last();
        await presetDialog.locator('.popup-input').fill('TextOnlyPreset');
        await presetDialog.locator('.popup-button-ok').click();
        await expect(page.locator('dialog.popup[open]')).toHaveCount(0);

        await charMode.selectOption('text_only');
        await img2imgEnabled.uncheck();
        await styleEnabled.uncheck();

        const presetSelect = page.locator('#sd_generation_preset');
        await presetSelect.selectOption({ label: 'Default' });
        await expect(charEnabled).toBeChecked();
        await expect(charMode).toHaveValue('text_and_image');
        await expect(img2imgEnabled).toBeChecked();
        await expect(styleEnabled).toBeChecked();

        await presetSelect.selectOption({ label: 'TextOnlyPreset' });
        await expect(charEnabled).toBeChecked();
        await expect(charMode).toHaveValue('text_only');
        await expect(img2imgEnabled).not.toBeChecked();
        await expect(styleEnabled).not.toBeChecked();

        await presetSelect.selectOption({ label: 'Default' });
        await expect(charEnabled).toBeChecked();
        await charEnabled.uncheck();
        await img2imgEnabled.uncheck();
        const resetSaved = page.waitForResponse((response) => {
            const pathname = new URL(response.url()).pathname;
            return (pathname === '/api/settings/save' || pathname === '/api/settings/patch')
                && response.request().method() === 'POST';
        }, { timeout: 15_000 });
        await styleEnabled.uncheck();
        expect((await resetSaved).ok()).toBe(true);
        await closeAnyOpenTopSettingsDrawer(page);
    });

    test('preserves locked illustrations on message re-run, edits from source image via img2img, and switches history versions across reload', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await connectChatCompletion(page);

        await openSdSettings(page);
        await page.locator('#sd_source').selectOption('auto');
        await page.locator('#sd_auto_url').fill(sdMock.baseURL);
        await page.locator('#sd_auto_validate').click();
        await expect(page.locator('#sd_model option').first()).toBeAttached({ timeout: 15_000 });
        await expect(page.locator('#sd_img2img_enabled')).not.toBeChecked();

        await closeAnyOpenTopSettingsDrawer(page);
        const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
        await setExtensionSettingMaster(sdCard, true);
        await setExtensionSettingField(sdCard, 'autoGenerate', true);
        await closeWorkbench(page);

        await sendMessageAndAwaitReply(page, 'Show both instruments.');
        await page.waitForFunction(() => {
            const message = window.Luker.getContext().chat.at(-1);
            return (message?.extra?.illustrations || []).length === 2;
        }, null, { timeout: 60_000 });

        const initialRecords = await page.evaluate(() => window.Luker.getContext().chat.at(-1).extra.illustrations);
        expect(initialRecords).toHaveLength(2);
        const lockedCandidate = initialRecords[0];
        const unlockedCandidate = initialRecords[1];

        await page.locator(`.mes_text img[data-illustration-id="${lockedCandidate.id}"]`).click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await page.locator('#sd_illustration_action_toggle_lock').click();
        await expect.poll(() => page.evaluate((id) => {
            const recs = window.Luker.getContext().chat.at(-1).extra.illustrations;
            return Boolean(recs.find(r => r.id === id)?.locked);
        }, lockedCandidate.id)).toBe(true);
        await page.keyboard.press('Escape');
        await expect(page.locator('#sd_illustration_actions')).toHaveCount(0);

        const message = page.locator('.mes:not([is_user="true"]):not([is_system="true"])').last();
        await message.hover();
        await message.locator('.extraMesButtonsHint').click();
        await message.locator('.sd_illustration_gen').click();
        const confirmReplace = page.locator('dialog.popup[open]').last();
        await expect(confirmReplace).toContainText('This message already has illustrations. Replace them?');
        await confirmReplace.locator('.popup-button-ok').click();

        await page.waitForFunction(({ lockedId, oldUnlockedId }) => {
            const msg = window.Luker.getContext().chat.at(-1);
            const recs = msg?.extra?.illustrations || [];
            return recs.some(r => r.id === lockedId && r.locked)
                && !recs.some(r => r.id === oldUnlockedId)
                && recs.length >= 2;
        }, { lockedId: lockedCandidate.id, oldUnlockedId: unlockedCandidate.id }, { timeout: 60_000 });

        const afterRerun = await page.evaluate(() => {
            const msg = window.Luker.getContext().chat.at(-1);
            return { mes: msg.mes, records: msg.extra.illustrations };
        });
        expect(afterRerun.mes).toContain(`data-illustration-id="${lockedCandidate.id}"`);
        const activeUnlocked = afterRerun.records.find(r => r.id !== lockedCandidate.id && afterRerun.mes.includes(`data-illustration-id="${r.id}"`));
        expect(activeUnlocked).toBeTruthy();

        await page.locator(`.mes_text img[data-illustration-id="${activeUnlocked.id}"]`).click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await expect(page.locator('#sd_illustration_action_edit_from_image')).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(page.locator('#sd_illustration_actions')).toHaveCount(0);

        await openSdSettings(page);
        await page.locator('#sd_img2img_enabled').check();
        await closeAnyOpenTopSettingsDrawer(page);

        const img2imgBefore = sdMock.requests.filter(r => r.url === '/sdapi/v1/img2img').length;
        await page.locator(`.mes_text img[data-illustration-id="${activeUnlocked.id}"]`).click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await page.locator('#sd_illustration_action_edit_from_image').click();
        const editPopup = page.locator('dialog.popup[open]').last();
        await editPopup.locator('.popup-input').last().fill('1girl, warm sunset glow');
        await editPopup.locator('.popup-button-ok').click();

        await expect.poll(
            () => sdMock.requests.filter(r => r.url === '/sdapi/v1/img2img').length,
            { timeout: 60_000 },
        ).toBe(img2imgBefore + 1);
        const img2imgCall = sdMock.requests.filter(r => r.url === '/sdapi/v1/img2img').at(-1);
        expect(Array.isArray(img2imgCall.body.init_images)).toBe(true);
        expect(img2imgCall.body.init_images).toHaveLength(1);

        await page.waitForFunction((parentId) => {
            const recs = window.Luker.getContext().chat.at(-1)?.extra?.illustrations || [];
            return recs.some(r => r.parentId === parentId);
        }, activeUnlocked.id, { timeout: 60_000 });

        const editedChild = await page.evaluate((parentId) => {
            const recs = window.Luker.getContext().chat.at(-1).extra.illustrations;
            return recs.find(r => r.parentId === parentId);
        }, activeUnlocked.id);
        expect(editedChild).toBeTruthy();
        await expect(page.locator(`.mes_text img[data-illustration-id="${editedChild.id}"]`)).toBeVisible();

        const sdRequestsBeforeSwitch = sdMock.requests.filter(
            r => r.url === '/sdapi/v1/txt2img' || r.url === '/sdapi/v1/img2img',
        ).length;
        await page.locator(`.mes_text img[data-illustration-id="${editedChild.id}"]`).click();
        await expect(page.locator('#sd_illustration_actions')).toBeVisible();
        await page.locator('#sd_illustration_action_history').click();
        await expect(page.locator('#sd_illustration_history_list')).toBeVisible();
        await page.locator(`#sd_illustration_history_list .sd_illustration_history_switch[data-illustration-switch-id="${activeUnlocked.id}"]`).click();

        await expect(page.locator(`.mes_text img[data-illustration-id="${activeUnlocked.id}"]`)).toBeVisible({ timeout: 10_000 });
        expect(sdMock.requests.filter(
            r => r.url === '/sdapi/v1/txt2img' || r.url === '/sdapi/v1/img2img',
        )).toHaveLength(sdRequestsBeforeSwitch);

        await page.reload();
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        await expect(page.locator(`.mes_text img[data-illustration-id="${activeUnlocked.id}"]`)).toBeVisible({ timeout: 15_000 });
        await expect(page.locator(`.mes_text img[data-illustration-id="${lockedCandidate.id}"]`)).toBeVisible({ timeout: 15_000 });
        const persistedLock = await page.evaluate((id) => {
            const recs = window.Luker.getContext().chat.at(-1)?.extra?.illustrations || [];
            return Boolean(recs.find(r => r.id === id)?.locked);
        }, lockedCandidate.id);
        expect(persistedLock).toBe(true);
    });
});
