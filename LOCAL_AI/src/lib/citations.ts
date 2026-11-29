/**
 * 引用溯源（Citation Grounding）的纯函数工具：
 * - 把回答中的 [1]、【2】、[1, 3] 转成可点击的角标链接
 * - 找出回答里引用了某个来源的句子（“主张”）
 * - 在原文片段里找出与主张最匹配的句子并高亮
 * - 把相邻的重叠分块拼接成连续的上下文
 */

/** 代码块、行内代码和公式（$…$、$$…$$）不做任何替换 */
const PROTECTED_SPLIT = /(```[\s\S]*?(?:```|$)|`[^`\n]*`|\$\$[\s\S]*?\$\$|\$[^$\n]+\$)/

/** 单个引用：[1]、【1】、[1, 2]、[1，2、3] */
const ONE_MARKER = String.raw`[[【]\d{1,2}(?:\s*[,，、]\s*\d{1,2})*[\]】]`
/**
 * 一串相邻的引用（[1][2] 算一串）。只有整串的第一个需要满足「前面不是字母数字或 ]」（避免误伤 arr[1][2]），
 * 后面不能紧跟 (（避免误伤已有的 markdown 链接）
 */
const MARKER = new RegExp(String.raw`(?<![\w\]])(?:${ONE_MARKER})+(?!\()`, 'g')
const LEADING_MARKERS = new RegExp(String.raw`^\s*(?:${ONE_MARKER})+`)

function markerNumbers(run: string): number[] {
  return (run.match(/\d{1,2}/g) ?? []).map(Number)
}

/** 把引用标记转成 markdown 链接 [n](#cite-n)，由 Markdown 组件渲染成角标；含超出来源数量编号的整串保持原样 */
export function linkCitations(text: string, max: number): string {
  if (!max) return text
  return text
    .split(PROTECTED_SPLIT)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(MARKER, (run) => {
            const nums = markerNumbers(run)
            if (!nums.length || !nums.every((n) => n >= 1 && n <= max)) return run
            return nums.map((n) => `[${n}](#cite-${n})`).join('')
          }),
    )
    .join('')
}

/** 去掉引用标记：历史回答放回上下文前用，避免旧编号和本轮检索的新编号混淆 */
export function stripCitations(text: string): string {
  return text
    .split(PROTECTED_SPLIT)
    .map((part, i) => (i % 2 ? part : part.replace(MARKER, '').replace(/[ \t]+([。，、！？；：,.!?;:])/g, '$1')))
    .join('')
}

/** 中英文分句；保留句末标点 */
export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？!?；;\n])|(?<=[.]\s)/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 去掉 markdown 语法符号和引用标记，只留下可比较、可展示的文字（普通的 - _ | 等字符保留） */
function plain(text: string): string {
  return text
    .replace(MARKER, '')
    .replace(/^\s*(?:[-*+>]|#{1,6}|\d+\.)\s+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s*\|\s*/g, ' ')
    .replace(/\s+/g, ' ')
    // 去掉引用标记后，标点前会留下空格
    .replace(/\s+([。，、！？；：,.!?;:])/g, '$1')
    .trim()
}

/** 回答中引用了第 n 个来源的句子；没有显式引用时返回 null */
export function claimFor(answer: string, n: number): string | null {
  const noCode = answer.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, ' ')
  // 「A是B。[1]」这种写法：分句后 [1] 会落到下一句开头，把它挪回上一句末尾
  const sentences: string[] = []
  for (const s of splitSentences(noCode)) {
    const lead = s.match(LEADING_MARKERS)
    if (lead && sentences.length) {
      sentences[sentences.length - 1] += lead[0]
      const rest = s.slice(lead[0].length).trim()
      if (rest) sentences.push(rest)
    } else sentences.push(s)
  }
  const hits = sentences.filter((s) => [...s.matchAll(MARKER)].some((m) => markerNumbers(m[0]).includes(n)))
  if (!hits.length) return null
  return plain(hits.join(' ')).slice(0, 400) || null
}

/** 字符二元组集合：对中文按字、对英文按字母都适用，不需要分词 */
function bigrams(text: string): Set<string> {
  const t = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  const out = new Set<string>()
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2))
  return out
}

/**
 * 给原文片段的每个句子打分（与主张的二元组重合度），返回需要高亮的句子下标。
 * 规则：重合度 ≥ 0.35 的都高亮；如果一个都没有，最好的那句只要 ≥ 0.15 也高亮。
 */
export function matchSentences(sentences: string[], claim: string): Set<number> {
  const target = bigrams(claim)
  const out = new Set<number>()
  if (target.size === 0) return out
  let best = -1
  let bestScore = 0
  sentences.forEach((s, i) => {
    // Markdown 标题行是结构信息，不是论据，不参与高亮
    if (/^#{1,6}\s/.test(s)) return
    const b = bigrams(s)
    // 太短的行（短语、列表标号）很容易「全部命中」，不参与高亮
    if (b.size < 5) return
    let hit = 0
    for (const g of b) if (target.has(g)) hit++
    const score = hit / b.size
    if (score >= 0.35) out.add(i)
    if (score > bestScore) {
      bestScore = score
      best = i
    }
  })
  if (out.size === 0 && best >= 0 && bestScore >= 0.15) out.add(best)
  return out
}

/**
 * 相邻分块之间有重叠（切分时保留了约 80 字），拼接显示时去掉重复部分：
 * 返回 next 去掉开头那段与 prev 结尾相同的文字后的剩余部分。
 */
export function trimOverlap(prev: string, next: string, maxOverlap = 160): string {
  const limit = Math.min(maxOverlap, prev.length, next.length)
  for (let len = limit; len >= 8; len--) {
    if (prev.endsWith(next.slice(0, len))) return next.slice(len)
  }
  return next
}
