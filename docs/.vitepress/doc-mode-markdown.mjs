const REGISTERED_INSTANCES = new WeakSet()

const DOC_MODE_OPEN_RE = /^(:{3,})\s*(quick|full)\s*$/
const QUICK_OPEN_LINE_RE = /^ {0,3}(:{3,})\s*quick\s*$/
const CONTAINER_OPEN_RE = /^(:{3,})[ \t]*[^:\s]/
const CONTAINER_CLOSE_RE = /^(:{3,})\s*$/

/**
 * Matches a CommonMark fenced code block opening line (trimmed).
 * @param {string} trimmedLine
 * @returns {{ char: '`' | '~', len: number } | null}
 */
function matchFenceOpen(trimmedLine) {
  const backtickMatch = trimmedLine.match(/^(`{3,})([^`]*)$/)
  if (backtickMatch) {
    return { char: '`', len: backtickMatch[1].length }
  }
  const tildeMatch = trimmedLine.match(/^(~{3,})(.*)$/)
  if (tildeMatch) {
    return { char: '~', len: tildeMatch[1].length }
  }
  return null
}

/**
 * Checks whether a trimmed line closes an open fenced code block.
 * @param {string} trimmedLine
 * @param {'`' | '~'} fenceChar
 * @param {number} fenceLen
 * @returns {boolean}
 */
function isFenceClose(trimmedLine, fenceChar, fenceLen) {
  if (!trimmedLine || trimmedLine[0] !== fenceChar) return false
  let count = 0
  while (count < trimmedLine.length && trimmedLine[count] === fenceChar) {
    count++
  }
  return count >= fenceLen && trimmedLine.slice(count).trim() === ''
}

/**
 * Strips `::: quick ... :::` containers from Markdown source for local search
 * indexing so search results only index canonical shared + full sections.
 * Tracks nested containers and backtick/tilde code fences to avoid premature
 * termination or stripping literal examples inside top-level code fences.
 *
 * @param {string} markdownSrc
 * @returns {string}
 */
export function stripQuickBlocksForSearch(markdownSrc) {
  if (!markdownSrc || !markdownSrc.includes(':::')) {
    return markdownSrc
  }

  const eol = markdownSrc.includes('\r\n') ? '\r\n' : '\n'
  const lines = markdownSrc.split(/\r?\n/)
  const out = []

  /** @type {{ char: '`' | '~', len: number } | null} */
  let outerFence = null
  /** @type {number[] | null} */
  let quickStack = null
  /** @type {{ char: '`' | '~', len: number } | null} */
  let quickFence = null

  for (const line of lines) {
    const trimmed = line.trim()

    if (quickStack !== null) {
      if (quickFence !== null) {
        if (isFenceClose(trimmed, quickFence.char, quickFence.len)) {
          quickFence = null
        }
        continue
      }

      const fenceOpen = matchFenceOpen(trimmed)
      if (fenceOpen) {
        quickFence = fenceOpen
        continue
      }

      const nestedOpen = trimmed.match(CONTAINER_OPEN_RE)
      if (nestedOpen) {
        quickStack.push(nestedOpen[1].length)
        continue
      }

      const closeMatch = trimmed.match(CONTAINER_CLOSE_RE)
      if (closeMatch && closeMatch[1].length >= quickStack[quickStack.length - 1]) {
        quickStack.pop()
        if (quickStack.length === 0) {
          quickStack = null
        }
      }
      continue
    }

    if (outerFence !== null) {
      out.push(line)
      if (isFenceClose(trimmed, outerFence.char, outerFence.len)) {
        outerFence = null
      }
      continue
    }

    const fenceOpen = matchFenceOpen(trimmed)
    if (fenceOpen) {
      outerFence = fenceOpen
      out.push(line)
      continue
    }

    const quickOpen = line.match(QUICK_OPEN_LINE_RE)
    if (quickOpen) {
      quickStack = [quickOpen[1].length]
      quickFence = null
      continue
    }

    out.push(line)
  }

  return out.join(eol)
}

/**
 * Registers zero-dependency `::: quick` and `::: full` block containers on a
 * markdown-it instance. Properly tracks nested containers (such as `::: tip`
 * and `::: warning`) and fenced code blocks (including `d2` diagrams and
 * fences containing literal `:::`) before closing the outer view container.
 *
 * @param {import('markdown-it')} md
 */
export function registerDocModeContainers(md) {
  if (REGISTERED_INSTANCES.has(md)) return
  REGISTERED_INSTANCES.add(md)

  function lukerDocModeRule(state, startLine, endLine, silent) {
    if (state.sCount[startLine] - state.blkIndent >= 4) {
      return false
    }

    const startPos = state.bMarks[startLine] + state.tShift[startLine]
    const maxPos = state.eMarks[startLine]
    const firstLine = state.src.slice(startPos, maxPos)
    const openMatch = firstLine.match(DOC_MODE_OPEN_RE)
    if (!openMatch) {
      return false
    }

    if (silent) {
      return true
    }

    const marker = openMatch[1]
    const mode = openMatch[2]
    const stack = [marker.length]
    /** @type {{ char: '`' | '~', len: number } | null} */
    let fence = null
    let nextLine = startLine
    let autoClosed = false

    while (nextLine + 1 < endLine) {
      nextLine++
      const lineStart = state.bMarks[nextLine] + state.tShift[nextLine]
      const lineEnd = state.eMarks[nextLine]

      if (lineStart < lineEnd && state.sCount[nextLine] < state.blkIndent) {
        break
      }

      const trimmed = state.src.slice(state.bMarks[nextLine], lineEnd).trim()

      if (fence !== null) {
        if (isFenceClose(trimmed, fence.char, fence.len)) {
          fence = null
        }
        continue
      }

      const fenceOpen = matchFenceOpen(trimmed)
      if (fenceOpen) {
        fence = fenceOpen
        continue
      }

      const nestedOpen = trimmed.match(CONTAINER_OPEN_RE)
      if (nestedOpen) {
        stack.push(nestedOpen[1].length)
        continue
      }

      const closeMatch = trimmed.match(CONTAINER_CLOSE_RE)
      if (closeMatch && closeMatch[1].length >= stack[stack.length - 1]) {
        stack.pop()
        if (stack.length === 0) {
          autoClosed = true
          break
        }
      }
    }

    const oldParent = state.parentType
    const oldLineMax = state.lineMax
    const contentEndLine = autoClosed ? nextLine : endLine

    state.parentType = 'container'
    state.lineMax = contentEndLine

    const openToken = state.push(`luker_doc_mode_${mode}_open`, 'div', 1)
    openToken.markup = marker
    openToken.block = true
    openToken.info = mode
    openToken.map = [startLine, contentEndLine]
    openToken.attrSet('class', `luker-doc-view luker-doc-view--${mode}`)
    openToken.attrSet('data-doc-mode', mode)

    state.md.block.tokenize(state, startLine + 1, contentEndLine)

    const closeToken = state.push(`luker_doc_mode_${mode}_close`, 'div', -1)
    closeToken.markup = marker
    closeToken.block = true

    state.parentType = oldParent
    state.lineMax = oldLineMax
    state.line = autoClosed ? nextLine + 1 : endLine

    return true
  }

  md.block.ruler.before('fence', 'luker_doc_mode', lukerDocModeRule, {
    alt: ['paragraph', 'reference', 'blockquote', 'list'],
  })
}
