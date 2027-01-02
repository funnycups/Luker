#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import process from 'node:process';
import { hideBin } from 'yargs/helpers';
import { runCli } from '../src/index.js';

process.stdout.on('error', (err) => {
    if (err?.code === 'EPIPE') {
        process.exit(0);
    }
    throw err;
});

const ac = new AbortController();
const onSignal = () => ac.abort();
process.once('SIGINT', onSignal);
process.once('SIGTERM', onSignal);

const code = await runCli(hideBin(process.argv), { signal: ac.signal });
if (code !== 0) {
    process.exit(code);
}
