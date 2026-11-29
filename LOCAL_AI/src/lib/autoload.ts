/**
 * 「刷新后自动加载」的安全措施：
 * 1. 崩溃保护：自动加载开始前写一个标记，结束（成功或报错）后删除。如果下次打开页面时标记还在，
 *    说明上次加载途中页面或显卡进程崩溃了，这次就不再自动加载，避免「打开即崩溃」的死循环。
 *    正常刷新或关闭页面会触发 pagehide，届时也会清掉标记，所以不会误判。
 * 2. 跨标签页协调：已经加载了模型的标签页持有一个共享的 Web Lock。新打开的标签页发现别的标签页
 *    持有这个锁，就不自动加载，免得同一块显卡上同时放两份模型导致显存不足。
 */

export const MODEL_LOCK = 'localmind-model'
const PENDING_KEY = 'localmind.autoload-pending'

export function markAutoLoadPending(): void {
  try {
    localStorage.setItem(PENDING_KEY, String(Date.now()))
  } catch {
    /* ignore */
  }
  addEventListener('pagehide', clearAutoLoadPending, { once: true })
}

export function clearAutoLoadPending(): void {
  // 加载结束后不再需要「关闭页面时清标记」的监听
  removeEventListener('pagehide', clearAutoLoadPending)
  try {
    localStorage.removeItem(PENDING_KEY)
  } catch {
    /* ignore */
  }
}

export function wasAutoLoadInterrupted(): boolean {
  try {
    return localStorage.getItem(PENDING_KEY) !== null
  } catch {
    return false
  }
}

/** 本站的其他标签页（或窗口）是否已经加载了模型 */
export async function anotherTabHoldsModel(): Promise<boolean> {
  try {
    const q = await navigator.locks?.query()
    return !!q && [...(q.held ?? []), ...(q.pending ?? [])].some((l) => l.name === MODEL_LOCK)
  } catch {
    return false
  }
}

/** 持有模型锁，返回释放函数。释放函数可以在锁真正拿到之前调用，届时会立即释放 */
export function holdModelLock(): () => void {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  try {
    navigator.locks?.request(MODEL_LOCK, { mode: 'shared' }, () => held).catch(() => {})
  } catch {
    /* 不支持 Web Locks 的浏览器：不做跨标签页协调 */
  }
  return release
}
