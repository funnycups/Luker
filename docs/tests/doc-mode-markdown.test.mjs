import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMarkdownRenderer } from '../node_modules/vitepress/dist/node/index.js'
import {
  registerDocModeContainers,
  stripQuickBlocksForSearch,
} from '../.vitepress/doc-mode-markdown.mjs'

const DOCS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function createTestMd() {
  return createMarkdownRenderer(DOCS_DIR, {
    config(md) {
      registerDocModeContainers(md)
    },
  })
}

describe('stripQuickBlocksForSearch', () => {
  it('removes ::: quick blocks while preserving shared H1, tip, and ::: full content', () => {
    const src = [
      '# Regex Rule Scope',
      '',
      '::: tip What scope controls',
      'Scope decides which text pipeline receives the regex rule.',
      ':::',
      '',
      '::: quick',
      '## Quick Recipe {#quick-recipe}',
      '',
      '1. Check **AI Output** and **Plugin Requests**.',
      ':::',
      '',
      '::: full',
      '## Detailed Pipeline',
      '',
      'Full reference explanation lives here.',
      ':::',
      '',
    ].join('\n')

    const stripped = stripQuickBlocksForSearch(src)

    assert.match(stripped, /# Regex Rule Scope/)
    assert.match(stripped, /What scope controls/)
    assert.match(stripped, /Scope decides which text pipeline/)
    assert.doesNotMatch(stripped, /Quick Recipe/)
    assert.doesNotMatch(stripped, /Check \*\*AI Output\*\*/)
    assert.match(stripped, /## Detailed Pipeline/)
    assert.match(stripped, /Full reference explanation lives here\./)
  })

  it('handles nested ::: tip / ::: warning and fenced code blocks containing literal ::: inside ::: quick', () => {
    const src = [
      '# Nested Test',
      '',
      '::: quick',
      '## Quick Steps {#quick-steps}',
      '',
      '::: tip Nested Tip',
      'Inside nested tip.',
      ':::',
      '',
      '```markdown',
      ':::',
      '::: full',
      'literal fence line',
      '```',
      '',
      '~~~text',
      ':::',
      '~~~',
      '',
      '::: warning Nested Warning',
      'Inside nested warning.',
      ':::',
      '',
      'Trailing line still inside quick.',
      ':::',
      '',
      '::: full',
      '## Real Full Section',
      '',
      'Must remain intact after complex quick block.',
      ':::',
    ].join('\n')

    const stripped = stripQuickBlocksForSearch(src)

    assert.match(stripped, /# Nested Test/)
    assert.doesNotMatch(stripped, /Quick Steps/)
    assert.doesNotMatch(stripped, /Inside nested tip/)
    assert.doesNotMatch(stripped, /literal fence line/)
    assert.doesNotMatch(stripped, /Inside nested warning/)
    assert.doesNotMatch(stripped, /Trailing line still inside quick/)
    assert.match(stripped, /## Real Full Section/)
    assert.match(stripped, /Must remain intact after complex quick block\./)
  })

  it('handles 4-backtick outer fence containing 3-backtick fence and literal :::', () => {
    const src = [
      '::: quick',
      '````markdown',
      '```',
      ':::',
      '```',
      '````',
      'Still inside quick after 4-backtick fence.',
      ':::',
      '',
      '::: full',
      'Preserved full paragraph.',
      ':::',
    ].join('\n')

    const stripped = stripQuickBlocksForSearch(src)

    assert.doesNotMatch(stripped, /Still inside quick/)
    assert.match(stripped, /Preserved full paragraph\./)
  })

  it('does not strip ::: quick literal examples inside top-level fenced code blocks', () => {
    const src = [
      '# Authoring Guide',
      '',
      '```markdown',
      '::: quick',
      'Example quick syntax in docs.',
      ':::',
      '```',
      '',
      '::: quick',
      'Real quick block to strip.',
      ':::',
    ].join('\n')

    const stripped = stripQuickBlocksForSearch(src)

    assert.match(stripped, /Example quick syntax in docs\./)
    assert.doesNotMatch(stripped, /Real quick block to strip\./)
  })

  it('preserves d2 fenced diagrams inside ::: full blocks', () => {
    const src = [
      '::: quick',
      'Quick text only.',
      ':::',
      '',
      '::: full',
      '## Flow Diagram',
      '',
      '```d2',
      'direction: right',
      'saved -> display',
      'saved -> prompt',
      '```',
      ':::',
    ].join('\n')

    const stripped = stripQuickBlocksForSearch(src)

    assert.doesNotMatch(stripped, /Quick text only/)
    assert.match(stripped, /```d2[\s\S]*saved -> prompt[\s\S]*```/)
  })

  it('supports 4-colon outer ::: quick containing 3-colon nested containers', () => {
    const src = [
      ':::: quick',
      '::: tip Inner',
      'Inner tip text.',
      ':::',
      'Still in 4-colon quick.',
      '::::',
      '',
      'Outside after 4-colon quick.',
    ].join('\n')

    const stripped = stripQuickBlocksForSearch(src)

    assert.doesNotMatch(stripped, /Inner tip text/)
    assert.doesNotMatch(stripped, /Still in 4-colon quick/)
    assert.match(stripped, /Outside after 4-colon quick\./)
  })
})

describe('registerDocModeContainers', () => {
  it('renders ::: quick and ::: full into dedicated wrapper divs with data-doc-mode attributes', async () => {
    const md = await createTestMd()
    const src = [
      '# Demo Page',
      '',
      '::: quick',
      '## Quick Steps {#quick-steps}',
      '',
      'Do step one.',
      ':::',
      '',
      '::: full',
      '## Full Reference',
      '',
      'Detailed documentation.',
      ':::',
    ].join('\n')

    const html = md.render(src)

    assert.match(
      html,
      /<div class="luker-doc-view luker-doc-view--quick" data-doc-mode="quick">[\s\S]*<h2 id="quick-steps"[\s\S]*Do step one\.[\s\S]*<\/div>/,
    )
    assert.match(
      html,
      /<div class="luker-doc-view luker-doc-view--full" data-doc-mode="full">[\s\S]*<h2 id="full-reference"[\s\S]*Detailed documentation\.[\s\S]*<\/div>/,
    )
  })

  it('correctly nests ::: tip, ::: warning, and code fences containing literal ::: without premature closing', async () => {
    const md = await createTestMd()
    const src = [
      '::: quick',
      'Before nested tip.',
      '',
      '::: tip Nested Tip Title',
      'Tip body.',
      ':::',
      '',
      '```markdown',
      ':::',
      'not closing quick',
      '```',
      '',
      '::: warning Nested Warning Title',
      'Warning body.',
      ':::',
      '',
      'After nested blocks inside quick.',
      ':::',
      '',
      '::: full',
      'Full block body.',
      ':::',
    ].join('\n')

    const html = md.render(src)

    const quickMatch = html.match(
      /<div class="luker-doc-view luker-doc-view--quick" data-doc-mode="quick">([\s\S]*?)<\/div>\s*<div class="luker-doc-view luker-doc-view--full" data-doc-mode="full">([\s\S]*?)<\/div>/,
    )
    assert.ok(quickMatch, 'Expected contiguous quick and full containers')
    const [, quickInner, fullInner] = quickMatch

    assert.match(quickInner, /Before nested tip\./)
    assert.match(quickInner, /Nested Tip Title/)
    assert.match(quickInner, /Tip body\./)
    assert.match(quickInner, /not closing quick/)
    assert.match(quickInner, /Nested Warning Title/)
    assert.match(quickInner, /Warning body\./)
    assert.match(quickInner, /After nested blocks inside quick\./)
    assert.match(fullInner, /Full block body\./)
    assert.doesNotMatch(fullInner, /After nested blocks inside quick/)
  })

  it('preserves d2 fence tokens inside ::: full for diagram plugins', async () => {
    const md = await createTestMd()
    const src = [
      '::: quick',
      'Short recipe.',
      ':::',
      '',
      '::: full',
      '## Architecture Flow',
      '',
      '```d2',
      'direction: right',
      'input -> output',
      '```',
      ':::',
    ].join('\n')

    const tokens = md.parse(src, {})
    const d2Token = tokens.find(
      (token) => token.type === 'fence' && token.info.trim().toLowerCase() === 'd2',
    )
    assert.ok(d2Token, 'Expected d2 fence token to be emitted inside ::: full')
    assert.match(d2Token.content, /input -> output/)

    const fullOpenIdx = tokens.findIndex((t) => t.type === 'luker_doc_mode_full_open')
    const fullCloseIdx = tokens.findIndex((t) => t.type === 'luker_doc_mode_full_close')
    const d2Idx = tokens.indexOf(d2Token)
    assert.ok(fullOpenIdx >= 0 && fullCloseIdx > fullOpenIdx)
    assert.ok(d2Idx > fullOpenIdx && d2Idx < fullCloseIdx)
  })

  it('supports 4-colon outer :::: quick / :::: full containers wrapping 3-colon containers', async () => {
    const md = await createTestMd()
    const src = [
      ':::: quick',
      '::: tip Quick Tip',
      'Tip inside 4-colon quick.',
      ':::',
      'After tip inside 4-colon quick.',
      '::::',
      '',
      ':::: full',
      'Inside 4-colon full.',
      '::::',
    ].join('\n')

    const html = md.render(src)
    const match = html.match(
      /<div class="luker-doc-view luker-doc-view--quick" data-doc-mode="quick">([\s\S]*?)<\/div>\s*<div class="luker-doc-view luker-doc-view--full" data-doc-mode="full">([\s\S]*?)<\/div>/,
    )
    assert.ok(match, 'Expected 4-colon quick and full divs')
    assert.match(match[1], /Tip inside 4-colon quick\./)
    assert.match(match[1], /After tip inside 4-colon quick\./)
    assert.match(match[2], /Inside 4-colon full\./)
  })
})
