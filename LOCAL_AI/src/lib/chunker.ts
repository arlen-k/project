/**
 * 文本切分：先按句子/段落切成小单元，再贪心拼成 ~size 字符的块，块之间保留 overlap 字符重叠，
 * 保证检索时跨块的上下文不至于断裂。中英文都按字符计长度。
 */
export function chunkText(text: string, size = 500, overlap = 80): string[] {
  const clean = text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t ]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!clean) return []

  const step = Math.max(1, size - overlap)
  const units: string[] = []
  for (const part of clean.split(/(?<=[。！？!?；;\n])|(?<=[.]\s)/)) {
    if (!part) continue
    if (part.length <= size) units.push(part)
    else for (let i = 0; i < part.length; i += step) units.push(part.slice(i, i + size))
  }

  const chunks: string[] = []
  let cur = ''
  for (const u of units) {
    if (cur && cur.length + u.length > size) {
      const trimmed = cur.trim()
      if (trimmed) chunks.push(trimmed)
      cur = cur.slice(Math.max(0, cur.length - overlap))
    }
    cur += u
  }
  const last = cur.trim()
  if (last && (chunks.length === 0 || !chunks[chunks.length - 1].endsWith(last))) chunks.push(last)
  return chunks
}
