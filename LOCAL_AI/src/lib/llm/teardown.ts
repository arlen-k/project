/**
 * 后端销毁时的安全措施。
 *
 * 问题：生成进行中如果直接终止 Worker（卸载、换模型、释放显存、显卡设备丢失），
 * 正在等待 Worker 回复的 Promise 永远不会结束，界面会一直停在「生成中」。
 * 做法：所有对 Worker 的等待都经过 Aborter.race()，销毁时 abortAll() 让它们立刻以错误结束。
 */
export class Aborter {
  private rejects = new Set<(e: Error) => void>()

  race<T>(p: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.rejects.add(reject)
      p.then(resolve, reject).finally(() => this.rejects.delete(reject))
    })
  }

  abortAll(reason = '模型已卸载，本次生成已中止'): void {
    for (const reject of this.rejects) reject(new Error(reason))
    this.rejects.clear()
  }
}

/** 等待 p，但最多等 ms 毫秒（Worker 卡死时 unload 的回复可能永远不来） */
export async function settleWithin(p: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (!p) return
  await Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))])
}
