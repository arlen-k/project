import { memo, useMemo, type ReactElement } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { linkCitations } from '../lib/citations'
import { CodeBlock } from './CodeBlock'

/** 把 \( \) \[ \] 形式的公式转换成 remark-math 识别的 $ / $$（跳过代码块和行内代码） */
function normalizeMath(text: string): string {
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\\\[([\s\S]+?)\\\]/g, (_, m) => `\n$$\n${m}\n$$\n`)
            .replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => `$${m}$`),
    )
    .join('')
}

function makeComponents(onCite?: (n: number) => void): Components {
  return {
    pre({ children }) {
      const child = children as ReactElement<{ className?: string; children?: unknown }>
      const className = child?.props?.className ?? ''
      const lang = /language-([\w+-]+)/.exec(className)?.[1] ?? ''
      const code = String(child?.props?.children ?? '').replace(/\n$/, '')
      return <CodeBlock code={code} lang={lang} />
    },
    a({ href, children }) {
      // 引用角标：linkCitations 生成的 [n](#cite-n)
      const cite = href?.match(/^#cite-(\d+)$/)
      if (cite && onCite) {
        const n = Number(cite[1])
        return (
          <button
            type="button"
            onClick={() => onCite(n)}
            title={`查看来源 [${n}]`}
            className="mx-0.5 inline-flex h-[18px] min-w-[18px] -translate-y-1 items-center justify-center rounded bg-indigo-100 px-1 align-baseline font-mono text-[11px] font-semibold leading-none text-indigo-700 no-underline transition hover:bg-indigo-600 hover:text-white dark:bg-indigo-950 dark:text-indigo-300 dark:hover:bg-indigo-500 dark:hover:text-white"
          >
            {n}
          </button>
        )
      }
      return (
        <a href={href} target="_blank" rel="noreferrer noopener">
          {children}
        </a>
      )
    },
    table({ children }) {
      return (
        <div className="overflow-x-auto">
          <table>{children}</table>
        </div>
      )
    },
  }
}

const plainComponents = makeComponents()

export const Markdown = memo(function Markdown({
  text,
  citeCount = 0,
  onCite,
}: {
  text: string
  /** 来源数量；大于 0 时把回答里的 [n] 渲染成可点击的角标 */
  citeCount?: number
  onCite?: (n: number) => void
}) {
  const components = useMemo(() => (onCite && citeCount ? makeComponents(onCite) : plainComponents), [onCite, citeCount])
  const source = useMemo(() => {
    const md = normalizeMath(text)
    return onCite && citeCount ? linkCitations(md, citeCount) : md
  }, [text, onCite, citeCount])
  return (
    <div className="prose prose-zinc max-w-none text-[15px] leading-7 dark:prose-invert prose-pre:my-0 prose-p:my-2 prose-li:my-0.5 prose-headings:mt-4 prose-headings:mb-2">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} components={components}>
        {source}
      </ReactMarkdown>
    </div>
  )
})
