/**
 * 加载后自检：问一个所有模型都会答的问题，temperature=0。
 * 已知 web-llm 在部分显卡/驱动组合上（例如 RTX 5070 + 驱动 610.88）会输出乱码，
 * 这类情况下回答里不会出现 "Paris"，据此判断当前后端在本机上不可用。
 */
export const SELF_TEST_PROMPT = 'What is the capital of France? Reply with only the city name.'
export const SELF_TEST_PASS = /paris|巴黎/i

/** 按显卡区分记录 web-llm 是否在本机上输出异常，「自动」模式据此选择后端 */
const KEY = 'localmind.webllm-health.v1'

export function gpuSignature(adapter?: { vendor: string; architecture: string; description: string }): string {
  return adapter ? [adapter.vendor, adapter.architecture, adapter.description].join('|') : ''
}

function readAll(): Record<string, 'ok' | 'broken'> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}')
  } catch {
    return {}
  }
}

export function isWebLLMBroken(signature: string): boolean {
  return readAll()[signature] === 'broken'
}

export function recordWebLLMHealth(signature: string, ok: boolean): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...readAll(), [signature]: ok ? 'ok' : 'broken' }))
  } catch {
    /* ignore */
  }
}
