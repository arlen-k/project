import { stripCitations } from './citations'
import type { ChatMessage } from './conversations'
import type { SearchHit } from './kb'
import type { LLMMessage } from './llm/types'

/** 去掉推理模型的 <think> 段落，避免把思考过程塞回上下文浪费窗口 */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim()
}

/** 拆分思考过程与正式回答；think 未闭合说明还在思考中 */
export function splitThinking(text: string): { thinking: string | null; answer: string; thinkingDone: boolean } {
  const start = text.indexOf('<think>')
  if (start === -1) return { thinking: null, answer: text, thinkingDone: true }
  const end = text.indexOf('</think>', start)
  if (end === -1) return { thinking: text.slice(start + 7).trim(), answer: '', thinkingDone: false }
  return {
    thinking: text.slice(start + 7, end).trim(),
    answer: (text.slice(0, start) + text.slice(end + 8)).trim(),
    thinkingDone: true,
  }
}

function ragBlock(hits: SearchHit[]): string {
  const refs = hits.map((h, i) => `[${i + 1}] 《${h.docName}》\n${h.text}`).join('\n\n')
  return [
    '下面是从用户本地知识库检索到的参考资料。请优先依据这些资料回答，并在用到资料的句子末尾用 [1]、[2] 的形式标注来源编号；',
    '如果资料与问题无关，请直接说明“知识库中没有找到相关内容”，再基于你自己的知识作答。',
    '',
    refs,
  ].join('\n')
}

function systemWith(systemPrompt: string, hits: SearchHit[]): string {
  return hits.length ? `${systemPrompt}\n\n${ragBlock(hits)}` : systemPrompt
}

/** 统计一组文本的 token 数 */
export type TokenCounter = (texts: string[]) => Promise<number[]>

const CJK = /[⺀-鿿가-힯豈-﫿＀-￯]/

/**
 * 没有分词器时的保守估算（WebLLM 不对外暴露分词接口）：
 * 中日韩字符按 1 个 token，其余按 3.5 个字符 1 个 token。千问对中文实际约 1~1.5 字/token，所以这是偏多的估计，宁可少放历史也不溢出。
 */
export function estimateTokens(text: string): number {
  let cjk = 0
  for (const ch of text) if (CJK.test(ch)) cjk++
  return Math.ceil(cjk + (text.length - cjk) / 3.5)
}

export const estimateCounter: TokenCounter = async (texts) => texts.map(estimateTokens)

/** 聊天模板给每条消息加的额外 token（<|im_start|>role\n … <|im_end|>\n 约 5 个），留一点余量 */
const PER_MESSAGE = 8
/** 预留给模板结尾（assistant 起始标记、思考开关等）的余量 */
const SAFETY = 64

export interface FitResult {
  messages: LLMMessage[]
  /** 估计的输入 token 数（system + 保留下来的历史） */
  promptTokens: number
  /** 因超出窗口而没有放进上下文的早期消息条数 */
  droppedMessages: number
  /** 实际放进 system 的检索片段（可能因过长去掉了相关度最低的几条）；回答里的 [n] 对应这里的顺序 */
  hitsUsed: SearchHit[]
}

/**
 * 滑动窗口：按真实 token 数（或保守估算）组装上下文，保证 输入 + 最大生成长度 ≤ 上下文窗口。
 * 1. 先放 system 和检索资料。资料过长（超过预算的 60%）时，从相关度最低的开始去掉；只剩一条仍过长就截短它
 * 2. 再从最新的消息往回放历史，放不下为止；最新的提问一定保留（过长时保留结尾部分）
 * 3. 历史必须以 user 消息开头
 */
export async function fitMessages(opts: {
  systemPrompt: string
  history: ChatMessage[]
  hits: SearchHit[]
  contextWindow: number
  maxTokens: number
  count: TokenCounter
}): Promise<FitResult> {
  const budget = Math.max(256, opts.contextWindow - opts.maxTokens - SAFETY)
  const systemLimit = budget * 0.6

  let hits = opts.hits
  let system = systemWith(opts.systemPrompt, hits)
  let [systemTokens] = await opts.count([system])
  while (hits.length > 1 && systemTokens + PER_MESSAGE > systemLimit) {
    hits = hits.slice(0, -1)
    system = systemWith(opts.systemPrompt, hits)
    ;[systemTokens] = await opts.count([system])
  }
  if (hits.length === 1 && systemTokens + PER_MESSAGE > systemLimit) {
    const keep = Math.max(200, Math.floor(hits[0].text.length * (systemLimit / systemTokens) * 0.9))
    system = systemWith(opts.systemPrompt, [{ ...hits[0], text: `${hits[0].text.slice(0, keep)}…` }])
    ;[systemTokens] = await opts.count([system])
  }
  // 窗口实在太小（或系统提示词很长）：宁可不带检索资料，也要给提问留出位置
  const minForQuestion = PER_MESSAGE * 8
  if (hits.length && budget - systemTokens - PER_MESSAGE < minForQuestion) {
    hits = []
    system = systemWith(opts.systemPrompt, hits)
    ;[systemTokens] = await opts.count([system])
  }

  // 历史回答去掉思考过程和 [n] 引用标记：旧编号对应的是当轮的检索结果，留着会和本轮的新编号混淆
  const contents = opts.history.map((m) => (m.role === 'assistant' ? stripCitations(stripThinking(m.content)) : m.content))
  const counts = await opts.count(contents)
  let remaining = budget - systemTokens - PER_MESSAGE
  const picked: LLMMessage[] = []
  let i = opts.history.length - 1
  for (; i >= 0; i--) {
    const content = contents[i]
    if (!content) continue
    const need = counts[i] + PER_MESSAGE
    if (need > remaining) {
      if (picked.length === 0) {
        // 最新的提问本身就放不下：按比例保留结尾部分（长文本粘贴时问题通常在最后）
        const ratio = Math.max(0.05, (remaining - PER_MESSAGE) / counts[i])
        const keep = Math.max(1, Math.floor(content.length * ratio))
        picked.unshift({ role: opts.history[i].role, content: `…${content.slice(-keep)}` })
        remaining = 0
        i--
      }
      break
    }
    picked.unshift({ role: opts.history[i].role, content })
    remaining -= need
  }
  let droppedMessages = 0
  for (let j = 0; j <= i; j++) if (contents[j]) droppedMessages++
  while (picked.length && picked[0].role !== 'user') {
    picked.shift()
    droppedMessages++
  }

  return {
    messages: [{ role: 'system', content: system }, ...picked],
    promptTokens: budget - remaining,
    droppedMessages,
    hitsUsed: hits,
  }
}
