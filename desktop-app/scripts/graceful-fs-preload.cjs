'use strict';

// Patch Node's fs module before electron-builder loads signing dependencies so
// unbounded concurrent fs.open calls queue on EMFILE instead of failing builds.
const fs = require('node:fs');
const gracefulFs = require('graceful-fs');

gracefulFs.gracefulify(fs);
