import { getScrollOffset, inBrowser, onContentUpdated, useRoute, useRouter } from 'vitepress'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { ComputedRef, Ref } from 'vue'

export type ReadingMode = 'full' | 'quick'

export const READING_MODE_LOCAL_KEY = 'luker-docs-reading-mode'
export const READING_MODE_SESSION_KEY = 'luker-docs-session-mode'

const modeRef = ref<ReadingMode>('full')
const pageOverrideRef = ref<ReadingMode | null>(null)
const hasDualModeRef = ref<boolean>(false)
const isReadyRef = ref<boolean>(false)

const effectiveModeRef = computed<ReadingMode>(() => pageOverrideRef.value ?? modeRef.value)

let hydratedFromEnvironment = false
let lastSeenLocationKey = ''
let lastSyncedPath = ''

function isReadingMode(value: string | null | undefined): value is ReadingMode {
  return value === 'quick' || value === 'full'
}

function safeReadStorage(storage: Storage, key: string): string | null {
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeWriteStorage(storage: Storage, key: string, value: string): void {
  try {
    storage.setItem(key, value)
  } catch {
    // Ignore restricted storage environments (e.g. sandboxed iframes).
  }
}

function safeRemoveStorage(storage: Storage, key: string): void {
  try {
    storage.removeItem(key)
  } catch {
    // Ignore restricted storage environments.
  }
}

function stripModeQueryParams(): void {
  if (!inBrowser) return
  try {
    const url = new URL(window.location.href)
    if (!url.searchParams.has('mode') && !url.searchParams.has('persist')) return
    url.searchParams.delete('mode')
    url.searchParams.delete('persist')
    const nextUrl = url.pathname + url.search + url.hash
    window.history.replaceState(window.history.state, '', nextUrl)
    lastSeenLocationKey = url.pathname + url.search
  } catch {
    // Ignore invalid URL contexts.
  }
}

function resolveModeFromEnvironment(): ReadingMode {
  if (!inBrowser) return 'full'

  try {
    const params = new URLSearchParams(window.location.search)
    const urlMode = params.get('mode')
    if (isReadingMode(urlMode)) {
      if (params.get('persist') === '1') {
        safeWriteStorage(window.localStorage, READING_MODE_LOCAL_KEY, urlMode)
        safeRemoveStorage(window.sessionStorage, READING_MODE_SESSION_KEY)
      } else {
        safeWriteStorage(window.sessionStorage, READING_MODE_SESSION_KEY, urlMode)
      }
      return urlMode
    }
  } catch {
    // Fall through to stored preferences.
  }

  const sessionMode = safeReadStorage(window.sessionStorage, READING_MODE_SESSION_KEY)
  if (isReadingMode(sessionMode)) return sessionMode

  const localMode = safeReadStorage(window.localStorage, READING_MODE_LOCAL_KEY)
  if (isReadingMode(localMode)) return localMode

  return 'full'
}

function applyDocumentAttributes(): void {
  if (!inBrowser) return
  const root = document.documentElement
  root.dataset.readingMode = modeRef.value
  root.dataset.hasDualMode = hasDualModeRef.value ? 'true' : 'false'
  if (pageOverrideRef.value) {
    root.dataset.pageModeOverride = pageOverrideRef.value
  } else {
    delete root.dataset.pageModeOverride
  }
}

function decodeHashId(hash: string): { rawId: string; decodedId: string } | null {
  if (!hash || hash === '#') return null
  const rawId = hash.startsWith('#') ? hash.slice(1) : hash
  if (!rawId) return null
  let decodedId = rawId
  try {
    decodedId = decodeURIComponent(rawId)
  } catch {
    decodedId = rawId
  }
  return { rawId, decodedId }
}

function findHashTarget(hash: string): HTMLElement | null {
  if (!inBrowser) return null
  const parsed = decodeHashId(hash)
  if (!parsed) return null
  return document.getElementById(parsed.decodedId) || document.getElementById(parsed.rawId)
}

function scrollToTargetElement(hash: string): void {
  if (!inBrowser) return
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const target = findHashTarget(hash)
      if (!target) return
      const paddingTop = Number.parseInt(window.getComputedStyle(target).paddingTop, 10) || 0
      const targetTop =
        window.scrollY +
        target.getBoundingClientRect().top -
        getScrollOffset() +
        paddingTop
      window.scrollTo({ left: 0, top: Math.max(0, targetTop), behavior: 'auto' })
    })
  })
}

function collectHiddenHeadingIds(): Set<string> {
  const hiddenIds = new Set<string>()
  if (!inBrowser) return hiddenIds

  const inactiveViewSelector =
    hasDualModeRef.value && effectiveModeRef.value === 'quick'
      ? '.vp-doc .luker-doc-view--full'
      : '.vp-doc .luker-doc-view--quick'

  const hiddenContainers = document.querySelectorAll(inactiveViewSelector)
  for (const container of hiddenContainers) {
    const identified = container.querySelectorAll('[id]')
    for (const el of identified) {
      if (el.id) hiddenIds.add(el.id)
    }
  }
  return hiddenIds
}

function filterOutlineElement(rootEl: Element, hiddenIds: Set<string>): number {
  const links = rootEl.querySelectorAll<HTMLAnchorElement>('a.outline-link')
  let visibleCount = 0
  for (const link of links) {
    const href = link.getAttribute('href') || ''
    const parsed = decodeHashId(href)
    const isHidden = Boolean(
      parsed && (hiddenIds.has(parsed.rawId) || hiddenIds.has(parsed.decodedId)),
    )
    const li = link.closest('li')
    if (li) {
      li.hidden = isHidden
      li.classList.toggle('luker-outline-hidden', isHidden)
    }
    if (isHidden && link.classList.contains('active')) {
      link.classList.remove('active')
    }
    if (!isHidden) {
      visibleCount++
    }
  }
  return visibleCount
}

function syncOutlineVisibility(): void {
  if (!inBrowser) return
  const hiddenIds = collectHiddenHeadingIds()

  const asideOutline = document.querySelector('.VPDocAsideOutline')
  if (asideOutline) {
    const visibleCount = filterOutlineElement(asideOutline, hiddenIds)
    asideOutline.classList.toggle('luker-outline-empty', visibleCount === 0)
    const activeLink = asideOutline.querySelector<HTMLElement>(
      'li:not(.luker-outline-hidden) > a.outline-link.active',
    )
    const marker = asideOutline.querySelector<HTMLElement>('.outline-marker')
    if (marker && !activeLink) {
      marker.style.opacity = '0'
    }
  }

  const mobileOutline = document.querySelector('.VPLocalNavOutlineDropdown .outline')
  if (mobileOutline) {
    filterOutlineElement(mobileOutline, hiddenIds)
  }

  requestAnimationFrame(() => {
    window.dispatchEvent(new Event('scroll'))
  })
}

function revealHiddenHashIfNeeded(hash: string, shouldScroll: boolean): boolean {
  if (!inBrowser || !hasDualModeRef.value) return false
  const target = findHashTarget(hash)
  if (!target) return false

  const viewEl = target.closest<HTMLElement>('.luker-doc-view')
  if (!viewEl) return false

  const targetMode = viewEl.dataset.docMode
  if (!isReadingMode(targetMode)) return false

  if (targetMode !== effectiveModeRef.value) {
    pageOverrideRef.value = targetMode
    applyDocumentAttributes()
    syncOutlineVisibility()
    if (shouldScroll) {
      scrollToTargetElement(hash)
    }
    return true
  }
  return false
}

function syncModeIfLocationChanged(): void {
  if (!inBrowser) return
  const currentKey = window.location.pathname + window.location.search
  if (!hydratedFromEnvironment || currentKey !== lastSeenLocationKey) {
    hydratedFromEnvironment = true
    lastSeenLocationKey = currentKey
    modeRef.value = resolveModeFromEnvironment()
  }
}

function syncPageState(options?: { forceClearOverride?: boolean }): void {
  if (!inBrowser) return

  syncModeIfLocationChanged()

  const currentPath = window.location.pathname
  if (options?.forceClearOverride || (lastSyncedPath && lastSyncedPath !== currentPath)) {
    pageOverrideRef.value = null
  }
  lastSyncedPath = currentPath

  hasDualModeRef.value = Boolean(document.querySelector('.vp-doc [data-doc-mode="quick"]'))
  isReadyRef.value = true
  applyDocumentAttributes()

  if (window.location.hash) {
    revealHiddenHashIfNeeded(window.location.hash, true)
  }

  syncOutlineVisibility()
}

function setMode(next: ReadingMode, options?: { persist?: boolean }): void {
  const persist = options?.persist ?? true
  modeRef.value = next
  pageOverrideRef.value = null

  if (inBrowser) {
    if (persist) {
      safeWriteStorage(window.localStorage, READING_MODE_LOCAL_KEY, next)
      safeRemoveStorage(window.sessionStorage, READING_MODE_SESSION_KEY)
    } else {
      safeWriteStorage(window.sessionStorage, READING_MODE_SESSION_KEY, next)
    }
    stripModeQueryParams()
    applyDocumentAttributes()
    nextTick(() => {
      syncOutlineVisibility()
    })
  }
}

function clearPageOverride(): void {
  pageOverrideRef.value = null
  if (inBrowser) {
    applyDocumentAttributes()
    nextTick(() => {
      syncOutlineVisibility()
    })
  }
}

export interface ReadingModeState {
  mode: Ref<ReadingMode>
  effectiveMode: ComputedRef<ReadingMode>
  pageOverride: Ref<ReadingMode | null>
  hasDualMode: Ref<boolean>
  isReady: Ref<boolean>
  setMode: (next: ReadingMode, options?: { persist?: boolean }) => void
  clearPageOverride: () => void
  syncPageState: () => void
}

export function useReadingMode(): ReadingModeState {
  return {
    mode: modeRef,
    effectiveMode: effectiveModeRef,
    pageOverride: pageOverrideRef,
    hasDualMode: hasDualModeRef,
    isReady: isReadyRef,
    setMode,
    clearPageOverride,
    syncPageState: () => syncPageState(),
  }
}

/**
 * Mounts route, hash, popstate, and outline DOM synchronization once in Layout.
 */
export function useReadingModeLifecycle(): void {
  const route = useRoute()
  const router = useRouter()
  let observer: MutationObserver | null = null
  let prevAfterRouteChange: ((to: string) => void | Promise<void>) | undefined
  let chainedAfterRouteChange: ((to: string) => Promise<void>) | null = null

  const onHashChange = () => {
    if (!inBrowser) return
    revealHiddenHashIfNeeded(window.location.hash, true)
  }

  const onPopState = () => {
    nextTick(() => {
      syncPageState()
    })
  }

  const onSamePageHashClick = (event: MouseEvent) => {
    if (!inBrowser || event.defaultPrevented || event.button !== 0) return
    const target = event.target
    if (!(target instanceof Element)) return
    const link = target.closest('a[href*="#"]')
    if (!link) return
    const href = link.getAttribute('href')
    if (!href) return
    try {
      const url = new URL(href, window.location.href)
      if (url.origin === window.location.origin && url.pathname === window.location.pathname && url.hash) {
        revealHiddenHashIfNeeded(url.hash, true)
      }
    } catch {
      // Ignore malformed hrefs.
    }
  }

  onMounted(() => {
    syncPageState()
    window.addEventListener('hashchange', onHashChange)
    window.addEventListener('popstate', onPopState)
    window.addEventListener('click', onSamePageHashClick, true)

    prevAfterRouteChange = router.onAfterRouteChange
    chainedAfterRouteChange = async (to: string) => {
      if (prevAfterRouteChange) {
        await prevAfterRouteChange(to)
      }
      await nextTick()
      syncPageState()
    }
    router.onAfterRouteChange = chainedAfterRouteChange

    const layoutRoot = document.querySelector('.Layout') || document.body
    observer = new MutationObserver((mutations) => {
      let shouldSyncOutline = false
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue
          if (
            node.matches('.items, .outline, .VPDocOutlineItem, .VPDocAsideOutline, .outline-link') ||
            node.querySelector('.outline-link, .VPDocAsideOutline')
          ) {
            shouldSyncOutline = true
          }
        }
      }
      if (shouldSyncOutline) syncOutlineVisibility()
    })
    observer.observe(layoutRoot, { childList: true, subtree: true })
  })

  onContentUpdated(() => {
    nextTick(() => {
      syncPageState()
    })
  })

  watch(
    () => route.path,
    (nextPath, prevPath) => {
      if (nextPath !== prevPath) {
        pageOverrideRef.value = null
      }
      nextTick(() => {
        syncPageState({ forceClearOverride: nextPath !== prevPath })
      })
    },
  )

  onUnmounted(() => {
    if (!inBrowser) return
    window.removeEventListener('hashchange', onHashChange)
    window.removeEventListener('popstate', onPopState)
    window.removeEventListener('click', onSamePageHashClick, true)
    if (router.onAfterRouteChange === chainedAfterRouteChange) {
      router.onAfterRouteChange = prevAfterRouteChange
    }
    chainedAfterRouteChange = null
    observer?.disconnect()
    observer = null
  })
}
