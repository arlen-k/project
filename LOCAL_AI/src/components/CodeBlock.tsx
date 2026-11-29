import { Check, Copy } from 'lucide-react'
import { memo, useEffect, useState } from 'react'

const cache = new Map<string, string>()

async function highlight(code: string, lang: string): Promise<string> {
  const key = `${lang}\u0000${code}`
  const hit = cache.get(key)
  if (hit) return hit
  const { codeToHtml, bundledLanguages } = await import('shiki/bundle/web')
  const html = await codeToHtml(code, {
    lang: lang in bundledLanguages ? lang : 'text',
    themes: { light: 'github-light', dark: 'github-dark' },
    defaultColor: false,
  })
  if (cache.size > 200) cache.clear()
  cache.set(key, html)
  return html
}

/** 代码块：Shiki 懒加载 + 去抖高亮。流式输出时代码不断变化，先显示纯文本，停顿 120ms 后再高亮。 */
export const CodeBlock = memo(function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [html, setHtml] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let alive = true
    const t = setTimeout(() => {
      highlight(code, lang)
        .then((h) => alive && setHtml(h))
        .catch(() => alive && setHtml(null))
    }, 120)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [code, lang])

  const copy = async () => {
    await navigator.clipboard.writeText(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 1200)
  }

  return (
    <div className="not-prose group my-3 overflow-hidden rounded-lg border border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex items-center justify-between border-b border-zinc-200 px-3 py-1.5 text-xs text-zinc-500 dark:border-zinc-800">
        <span className="font-mono">{lang || 'text'}</span>
        <button onClick={copy} className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-zinc-200 dark:hover:bg-zinc-800">
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      {html ? (
        <div className="shiki-wrap overflow-x-auto text-[13px] leading-relaxed" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre className="overflow-x-auto p-3 text-[13px] leading-relaxed">
          <code>{code}</code>
        </pre>
      )}
    </div>
  )
})
