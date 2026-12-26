import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  checkDistDirectory,
  findLeakedBoldMarkers,
} from '../scripts/check-rendered-markdown.mjs'

describe('check-rendered-markdown', () => {
  it('detects literal ** leaked into rendered <main> prose', () => {
    const html = `
      <html><body>
        <main class="main">
          <p>点击**+ 添加聊天**加入源聊天，并在弹窗中确认**保留全局人设？**。</p>
        </main>
      </body></html>
    `
    const hits = findLeakedBoldMarkers(html)
    assert.ok(hits.length >= 1)
    assert.match(hits.map((h) => h.snippet).join('\n'), /\*\*\+ 添加聊天\*\*/)
  })

  it('ignores ** inside <code>, <pre>, <script>, <style>, <svg>, and outside <main>', () => {
    const html = `
      <html>
        <head><style>/* **comment** */</style><script>const x = "a**b";</script></head>
        <body>
          <header>**header**</header>
          <main class="main">
            <p>Use <code>docs/**/*.md</code> and <strong>保留全局人设？</strong>.</p>
            <pre><code>const glob = "**/*";</code></pre>
            <svg><text>**svg**</text></svg>
          </main>
        </body>
      </html>
    `
    const hits = findLeakedBoldMarkers(html)
    assert.deepEqual(hits, [])
  })

  it('skips redirect HTML pages without a <main> element and scans directories cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-check-md-'))
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'redirect.html'),
        '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=/new"></head><body>**ignored**</body></html>',
      )
      fs.writeFileSync(
        path.join(tmpDir, 'clean.html'),
        '<html><body><main><p><strong>+ 添加聊天</strong></p></main></body></html>',
      )
      const cleanResult = checkDistDirectory(tmpDir)
      assert.equal(cleanResult.filesScanned, 2)
      assert.deepEqual(cleanResult.violations, [])

      fs.writeFileSync(
        path.join(tmpDir, 'bad.html'),
        '<html><body><main><p>在**消息/命令：**中填入内容</p></main></body></html>',
      )
      const dirtyResult = checkDistDirectory(tmpDir)
      assert.equal(dirtyResult.filesScanned, 3)
      assert.equal(dirtyResult.violations.length, 1)
      assert.equal(dirtyResult.violations[0].file, 'bad.html')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
