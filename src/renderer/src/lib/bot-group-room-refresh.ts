/** Keep one request outstanding per view and catch up as soon as a tab comes back online. */
export function refreshRoomWhileOpen(refresh: () => Promise<void>, delay: number): () => void {
  let disposed = false
  let busy = false
  let timer: ReturnType<typeof setTimeout> | undefined
  async function run() {
    if (disposed || busy) {
      return
    }
    clearTimeout(timer)
    busy = true
    try {
      await refresh()
    } finally {
      busy = false
      if (!disposed) {
        timer = setTimeout(run, document.hidden ? 10_000 : delay)
      }
    }
  }
  const wake = () => {
    if (!document.hidden) {
      void run()
    }
  }
  document.addEventListener('visibilitychange', wake)
  window.addEventListener('online', wake)
  void run()
  return () => {
    disposed = true
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', wake)
    window.removeEventListener('online', wake)
  }
}
