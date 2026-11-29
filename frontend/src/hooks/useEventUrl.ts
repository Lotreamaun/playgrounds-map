import { useEffect, useRef, useState } from 'react'

const PARAM = 'event'

function readInitialId(): number | null {
  const raw = new URLSearchParams(window.location.search).get(PARAM)
  if (raw == null || raw === '') return null
  const id = Number(raw)
  return Number.isInteger(id) ? id : null
}

function writeUrl(id: number | null) {
  const url = new URL(window.location.href)
  const current = url.searchParams.get(PARAM)
  if (id == null) {
    if (current == null) return
    url.searchParams.delete(PARAM)
  } else {
    if (current === String(id) && !url.searchParams.has('court')) return
    url.searchParams.set(PARAM, String(id))
    // Игра и площадка не могут быть в URL одновременно: event владеет ссылкой.
    url.searchParams.delete('court')
  }
  // Only replaceState: history entries are owned by the full-screen layers.
  window.history.replaceState(window.history.state, '', url)
}

interface Options {
  selectedId: number | null
  onOpen: (id: number) => void
}

/**
 * Keeps `?event=<id>` in sync with the open event; opens the one named at startup.
 * Деталь загружается напрямую, поэтому старая/отменённая игра не требует списка предстоящих.
 */
export function useEventUrl({ selectedId, onOpen }: Options) {
  const [initialId] = useState(readInitialId)
  const openedRef = useRef(false)
  const selectedIdRef = useRef(selectedId)

  useEffect(() => {
    selectedIdRef.current = selectedId
  })

  useEffect(() => {
    if (openedRef.current) return
    openedRef.current = true
    if (initialId != null) {
      writeUrl(initialId)
      onOpen(initialId)
    }
  }, [initialId, onOpen])

  useEffect(() => {
    writeUrl(selectedId)
  }, [selectedId])

  // Closing a layer pops a history entry, which can restore a stale URL.
  useEffect(() => {
    const onPopState = () => writeUrl(selectedIdRef.current)
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])
}