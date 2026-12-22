// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Configuration field registry for the Memory Graph configuration workbench.
 *
 * One entry per settings key the workbench may read or write. Each entry
 * describes the group, value kind, bounds / enum, code default, and — for
 * text keys — the markers a write must preserve. The registry is the single
 * source of truth shared by the catalog tool, the read dispatcher's view
 * projection, and the write validators.
 *
 * Values are addressed by full path `settings.<key>`. Node-type fields live
 * in the schema half of the working document and are not registered here.
 */

import {
    DEFAULT_CRAWL_SYSTEM_PROMPT,
    DEFAULT_EXTRACT_EDGE_RULES,
    DEFAULT_EXTRACT_TEMPLATE,
    DEFAULT_RAG_REWRITE_SYSTEM_PROMPT,
    DEFAULT_RECALL_FINALIZE_SYSTEM_PROMPT,
    DEFAULT_RECALL_ROUTE_SYSTEM_PROMPT,
} from './default-prompts.js';

function field(key, group, kind, label, summary, defaultValue, extra = {}) {
    return { path: `settings.${key}`, key, group, kind, label, summary, defaultValue, ...extra };
}

function intField(key, group, label, summary, defaultValue, bounds = {}) {
    return field(key, group, 'int', label, summary, defaultValue, bounds);
}

function boolField(key, group, label, summary, defaultValue) {
    return field(key, group, 'bool', label, summary, defaultValue);
}

function textField(key, group, label, summary, defaultValue, extra = {}) {
    return field(key, group, 'text', label, summary, defaultValue, extra);
}

const REGISTRY = [
    // ---- extraction -------------------------------------------------------
    field('extractMode', 'extraction', 'enum', 'Extraction graph mode', 'Extraction input strategy: oneshot sends the full graph input in one pass, crawl shows a compact index and reads selected nodes first.', 'oneshot', { values: ['oneshot', 'crawl'] }),
    intField('updateEvery', 'extraction', 'Update every N assistant turns', 'Trigger automatic extraction after N unextracted assistant turns accumulate.', 2, { min: 1 }),
    intField('extractBatchTurns', 'extraction', 'Extract batch assistant turns', 'Number of assistant turns covered by one extraction batch.', 2, { min: 1 }),
    intField('extractContextTurns', 'extraction', 'Extract context assistant turns', 'Number of preceding assistant turns attached to each extraction batch as context.', 2, { min: 1, max: 32 }),
    intField('extractExcludeRecentTurns', 'extraction', 'Exclude latest N assistant turns from graph extraction', 'Number of newest assistant turns withheld from extraction.', 0, { min: 0 }),
    boolField('extractConcurrent', 'extraction', 'Concurrent extraction', 'Run extraction for different node types concurrently instead of sequentially.', false),
    intField('extractMaxContinuations', 'extraction', 'Max follow-up rounds per extraction', 'Maximum number of follow-up tool rounds allowed within one extraction before failing. 0 requires single-round completion.', 3, { min: 0 }),
    intField('extractCrawlMaxRounds', 'extraction', 'Crawl max rounds', 'Maximum number of crawl read rounds before extraction starts.', 3, { min: 1, max: 5 }),
    intField('extractCrawlCandidateLimit', 'extraction', 'Crawl candidate limit', 'Maximum number of candidate nodes listed per crawl round. 0 means unlimited.', 40, { min: 0, max: 100 }),
    intField('extractCrawlMaxReads', 'extraction', 'Crawl read budget', 'Maximum number of node reads allowed in one crawl extraction.', 12, { min: 1, max: 30 }),
    textField('extractTemplate', 'extraction', 'Extraction Template', 'System template for the extraction request. Must keep the {{nodes}} and {{edges}} markers.', DEFAULT_EXTRACT_TEMPLATE, { markers: ['{{nodes}}', '{{edges}}'] }),
    textField('extractEdgeRules', 'extraction', 'Edge Rules', 'Edge rules appended to the extraction request.', DEFAULT_EXTRACT_EDGE_RULES),
    textField('extractCrawlSystemPrompt', 'extraction', 'Extraction Crawl Prompt', 'System prompt for the crawl-stage explorer that runs before extraction.', DEFAULT_CRAWL_SYSTEM_PROMPT),
    boolField('extractIncludeWorldInfo', 'extraction', 'Include world info in extraction requests', 'Attach resolved world info to extraction requests.', true),

    // ---- recall -----------------------------------------------------------
    textField('recallRouteSystemPrompt', 'recall', 'Recall Routing Prompt', 'First-stage LLM recall prompt that plans and drills into candidate nodes.', DEFAULT_RECALL_ROUTE_SYSTEM_PROMPT),
    textField('recallFinalizeSystemPrompt', 'recall', 'Recall Selection Prompt', 'Second-stage LLM recall prompt that picks the final node set.', DEFAULT_RECALL_FINALIZE_SYSTEM_PROMPT),
    intField('recallMaxIterations', 'recall', 'Recall max iterations', 'Maximum number of tool rounds for LLM recall.', 3, { min: 2, max: 6 }),
    intField('recallQueryMessages', 'recall', 'Recall query recent assistant turns', 'Number of recent assistant turns used to build the recall query.', 2, { min: 0, max: 64 }),
    intField('persistentInjectionMaxSeqDistance', 'recall', 'Persistent injection recency horizon (assistant turns, 0 = no limit)', 'Recency horizon for always-injected nodes in assistant turns — 0 means no limit.', 0, { min: 0 }),
    intField('llmVisibleRecentMessages', 'recall', 'Visible recent message layers for generation (0 = disabled)', 'Number of recent message layers visible to the generation model — 0 disables hiding.', 5, { min: 0, max: 200 }),
    boolField('recallIncludeWorldInfo', 'recall', 'Include world info in recall requests', 'Attach resolved world info to LLM recall requests.', true),

    // ---- query rewrite ----------------------------------------------------
    textField('ragRewriteSystemPrompt', 'query_rewrite', 'Query rewrite system prompt', 'System prompt for rewriting the recall query — used only by RAG recall with query rewrite enabled.', DEFAULT_RAG_REWRITE_SYSTEM_PROMPT),

    // ---- runtime ----------------------------------------------------------
    intField('toolCallRetryMax', 'runtime', 'Tool-call retries', 'Number of retries after a failed tool call.', 2, { min: 0 }),
    intField('rpmLimit', 'runtime', 'RPM limit (0 = unlimited)', 'Requests per minute limit — 0 means unlimited.', 0, { min: 0 }),
];

/** `Record<string, FieldDef>` keyed by the full `settings.<key>` path. */
export const CONFIG_FIELDS = Object.freeze(Object.fromEntries(REGISTRY.map(def => [def.path, Object.freeze(def)])));
