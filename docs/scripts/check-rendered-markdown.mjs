#!/usr/bin/env node
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_DIST_DIR = path.resolve(SCRIPT_DIR, '../.vitepress/dist')

/**
 * Extracts rendered prose text from the `<main>` region of a built VitePress
 * HTML document, stripping code blocks, inline code, scripts, styles, SVGs,
 * and HTML markup so only user-visible prose remains.
 *
 * @param {string} html
 * @returns {string}
 */
export function extractRenderedProse(html) {
  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)
  if (!mainMatch) return ''

  return mainMatch[1]
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, ' ')
    .replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * Finds any literal `**` sequences that leaked into rendered HTML prose due to
 * failed CommonMark emphasis parsing (e.g. punctuation touching `**` next to CJK).
 *
 * @param {string} html
 * @returns {Array<{ snippet: string }>}
 */
export function findLeakedBoldMarkers(html) {
  const prose = extractRenderedProse(html)
  if (!prose.includes('**')) return []

  const hits = []
  for (const match of prose.matchAll(/.{0,25}\*\*[^\r\n]{0,35}/g)) {
    hits.push({
      snippet: match[0].replace(/\s+/g, ' ').trim(),
    })
  }
  return hits
}

function collectHtmlFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectHtmlFiles(fullPath, out)
    } else if (entry.name.endsWith('.html')) {
      out.push(fullPath)
    }
  }
  return out
}

/**
 * Scans all built HTML files under `distDir` for leaked literal `**` markers.
 *
 * @param {string} distDir
 * @returns {{ filesScanned: number, violations: Array<{ file: string, snippet: string }> }}
 */
export function checkDistDirectory(distDir = DEFAULT_DIST_DIR) {
  if (!fs.existsSync(distDir)) {
    throw new Error(`Built docs directory does not exist: ${distDir}`)
  }

  const files = collectHtmlFiles(distDir)
  const violations = []

  for (const filePath of files) {
    const html = fs.readFileSync(filePath, 'utf-8')
    const hits = findLeakedBoldMarkers(html)
    if (hits.length > 0) {
      const rel = path.relative(distDir, filePath)
      for (const hit of hits) {
        violations.push({ file: rel, snippet: hit.snippet })
      }
    }
  }

  return { filesScanned: files.length, violations }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const targetDir = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_DIST_DIR
  const { filesScanned, violations } = checkDistDirectory(targetDir)

  if (violations.length > 0) {
    console.error(
      `[fail] check-rendered-markdown: found ${violations.length} leaked ** marker(s) across ${filesScanned} HTML files:`,
    )
    for (const v of violations) {
      console.error(`  ${v.file}: ${v.snippet}`)
    }
    process.exit(1)
  }

  console.log(
    `[ok] check-rendered-markdown: scanned ${filesScanned} HTML files, 0 leaked ** markers.`,
  )
}
