import util from 'node:util';
import process from 'node:process';
import http from 'node:http';
import https from 'node:https';

import './fetch-patch.js';
import { installLogCapture } from './log-capture.js';
import {
    setGlobalExtensionsDirectory,
    setServerPluginsDirectory,
    setBackupsDirectory,
} from './constants.js';
import {
    backendLogBuffer,
    configureDiagnosticReports,
    installConsoleCapture,
} from './server/diagnostics.js';
import { createServerApp } from './server/create-app.js';
import { createServerLifecycle } from './server/lifecycle.js';

export { backendLogBuffer };

installConsoleCapture();
configureDiagnosticReports(globalThis.DATA_ROOT);

// Unrestrict console logs display limit
util.inspect.defaultOptions.maxArrayLength = null;
util.inspect.defaultOptions.maxStringLength = null;
util.inspect.defaultOptions.depth = 4;
installLogCapture();

/** @type {import('./command-line.js').CommandLineArguments} */
const cliArgs = globalThis.COMMAND_LINE_ARGS;

setGlobalExtensionsDirectory(cliArgs.globalExtensionsPath);
setServerPluginsDirectory(cliArgs.serverPluginsPath);
setBackupsDirectory(cliArgs.backupsPath);

if (!cliArgs.enableIPv6 && !cliArgs.enableIPv4) {
    console.error('error: You can\'t disable all internet protocols: at least IPv6 or IPv4 must be enabled.');
    process.exit(1);
}

// Set keep-alive preference for all HTTP/HTTPS requests.
http.globalAgent = new http.Agent({ keepAlive: cliArgs.enableKeepAlive });
https.globalAgent = new https.Agent({ keepAlive: cliArgs.enableKeepAlive });

const {
    app,
    webpackMiddleware,
    inFlightRequests,
    apply404Middleware,
} = await createServerApp({
    cliArgs,
    dataRoot: globalThis.DATA_ROOT,
});

const lifecycle = createServerLifecycle({
    app,
    cliArgs,
    dataRoot: globalThis.DATA_ROOT,
    webpackMiddleware,
    inFlightRequests,
    apply404Middleware,
});

// Intentionally unawaited at top level so fatal boot failures terminate the
// process via unhandled rejection (expected by server.js and desktop-app/main.js).
lifecycle.startServer();
