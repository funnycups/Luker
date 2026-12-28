import lodash from 'lodash';
import Fuse from 'fuse.js';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import localforage from 'localforage';
import Handlebars from 'handlebars';
import css from '@adobe/css-tools';
import Bowser from 'bowser';
import DiffMatchPatch from 'diff-match-patch';
import SVGInject from '@iconfu/svg-inject';
import showdown from 'showdown';
import MarkdownIt from 'markdown-it';
import moment from 'moment';
import seedrandom from 'seedrandom';
import * as PopperCore from '@popperjs/core';
import droll from 'droll';
import morphdom from 'morphdom';
import { toggle as slideToggle } from 'slidetoggle';
import chalk from 'chalk';
import yaml from 'yaml';
import * as ChevrotainCore from 'chevrotain';
import { gzipSync, gzip } from 'fflate';
import { sha256 } from 'js-sha256';

// Register the common code-block languages eagerly; the remaining ~165 rare
// highlight.js grammars load on demand from the optional chunk when a code
// block explicitly declares one.
import langBash from 'highlight.js/lib/languages/bash';
import langC from 'highlight.js/lib/languages/c';
import langCpp from 'highlight.js/lib/languages/cpp';
import langCsharp from 'highlight.js/lib/languages/csharp';
import langCss from 'highlight.js/lib/languages/css';
import langDiff from 'highlight.js/lib/languages/diff';
import langDockerfile from 'highlight.js/lib/languages/dockerfile';
import langGo from 'highlight.js/lib/languages/go';
import langHttp from 'highlight.js/lib/languages/http';
import langIni from 'highlight.js/lib/languages/ini';
import langJava from 'highlight.js/lib/languages/java';
import langJavascript from 'highlight.js/lib/languages/javascript';
import langJson from 'highlight.js/lib/languages/json';
import langKotlin from 'highlight.js/lib/languages/kotlin';
import langLua from 'highlight.js/lib/languages/lua';
import langMarkdown from 'highlight.js/lib/languages/markdown';
import langPhp from 'highlight.js/lib/languages/php';
import langPlaintext from 'highlight.js/lib/languages/plaintext';
import langPython from 'highlight.js/lib/languages/python';
import langRuby from 'highlight.js/lib/languages/ruby';
import langRust from 'highlight.js/lib/languages/rust';
import langScss from 'highlight.js/lib/languages/scss';
import langShell from 'highlight.js/lib/languages/shell';
import langSql from 'highlight.js/lib/languages/sql';
import langSwift from 'highlight.js/lib/languages/swift';
import langTypescript from 'highlight.js/lib/languages/typescript';
import langXml from 'highlight.js/lib/languages/xml';
import langYaml from 'highlight.js/lib/languages/yaml';

const CORE_HLJS_LANGUAGES = [
    ['plaintext', langPlaintext],
    ['javascript', langJavascript],
    ['typescript', langTypescript],
    ['python', langPython],
    ['json', langJson],
    ['xml', langXml],
    ['css', langCss],
    ['scss', langScss],
    ['bash', langBash],
    ['shell', langShell],
    ['markdown', langMarkdown],
    ['yaml', langYaml],
    ['sql', langSql],
    ['c', langC],
    ['cpp', langCpp],
    ['csharp', langCsharp],
    ['java', langJava],
    ['go', langGo],
    ['rust', langRust],
    ['php', langPhp],
    ['ruby', langRuby],
    ['lua', langLua],
    ['diff', langDiff],
    ['ini', langIni],
    ['dockerfile', langDockerfile],
    ['http', langHttp],
    ['kotlin', langKotlin],
    ['swift', langSwift],
];

for (const [name, grammar] of CORE_HLJS_LANGUAGES) {
    hljs.registerLanguage(name, grammar);
}

// Materialize namespace imports so Webpack treats them as local values instead
// of namespace re-exports. The plain objects also match the legacy globals.
const Popper = { ...PopperCore };
const chevrotain = { ...ChevrotainCore };

const libBundle = {
    lodash,
    Fuse,
    DOMPurify,
    hljs,
    localforage,
    Handlebars,
    css,
    Bowser,
    DiffMatchPatch,
    SVGInject,
    showdown,
    MarkdownIt,
    moment,
    seedrandom,
    Popper,
    droll,
    morphdom,
    slideToggle,
    chalk,
    yaml,
    chevrotain,
    gzipSync,
    gzip,
    sha256,
    initialized: true,
};

export {
    lodash,
    Fuse,
    DOMPurify,
    hljs,
    localforage,
    Handlebars,
    css,
    Bowser,
    DiffMatchPatch,
    SVGInject,
    showdown,
    MarkdownIt,
    moment,
    seedrandom,
    Popper,
    droll,
    morphdom,
    slideToggle,
    chalk,
    yaml,
    chevrotain,
    gzipSync,
    gzip,
    sha256,
};

export default libBundle;
