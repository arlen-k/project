/**
 * 把用户上传的文件解析为纯文本（在主线程调度，重活交给各自的 Worker）：
 * - PDF：pdf.js。页数多时开多个 PDFWorker（各自独立线程）按页并行抽取文字
 * - Word（.docx）：mammoth 转成 HTML，再转成保留标题 / 列表 / 表格结构的纯文本
 * - HTML：去掉脚本样式后取正文；其余按纯文本读取
 */

export const ACCEPTED_FILES =
  '.txt,.md,.markdown,.pdf,.docx,.doc,.csv,.json,.html,.htm,.log,.js,.ts,.py,.java,.go,.rs,.c,.cpp,.yaml,.yml'

export type ParseProgress = (p: { done: number; total: number; unit: string }) => void

export async function parseFile(file: File, onProgress?: ParseProgress): Promise<string> {
  const name = file.name.toLowerCase()
  if (name.endsWith('.pdf')) return parsePdf(file, { onProgress })
  if (name.endsWith('.docx') || name.endsWith('.doc')) return parseDocx(file)
  const text = await file.text()
  if (/\.html?$/.test(name)) {
    const doc = new DOMParser().parseFromString(text, 'text/html')
    doc.querySelectorAll('script,style,noscript').forEach((n) => n.remove())
    return doc.body.textContent ?? ''
  }
  return text
}

// ---------------------------------------------------------------- Word

/** OLE2/CFB 文件头：旧版 .doc 和加密的 Office 文件都是这种格式，mammoth 无法读取 */
const OLE2 = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]

/** .docx 本质是 ZIP 包 */
const ZIP = [0x50, 0x4b, 0x03, 0x04]

async function parseDocx(file: File): Promise<string> {
  const buf = await file.arrayBuffer()
  const head = new Uint8Array(buf, 0, Math.min(8, buf.byteLength))
  const resave = '请用 Word / WPS 另存为 .docx 后再上传'
  if (OLE2.every((b, i) => head[i] === b)) {
    throw new Error(`「${file.name}」是旧版 .doc 或加密的 Office 文件，暂不支持。${resave}`)
  }
  if (!ZIP.every((b, i) => head[i] === b)) {
    // 网页或 WPS 导出的「.doc」常常其实是 RTF 或 HTML
    const start = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(2048, buf.byteLength)))
    if (start.startsWith('{\\rtf')) throw new Error(`「${file.name}」实际是 RTF 格式，暂不支持。${resave}`)
    if (/<html|<body|<!doctype html/i.test(start)) {
      const doc = new DOMParser().parseFromString(new TextDecoder().decode(buf), 'text/html')
      doc.querySelectorAll('script,style,noscript').forEach((n) => n.remove())
      return doc.body.textContent ?? ''
    }
    throw new Error(`「${file.name}」不是有效的 .docx 文件。${resave}`)
  }
  const { default: mammoth } = await import('mammoth')
  // 转 HTML 才能保留标题、列表、表格结构（extractRawText 会把它们全部抹平）；图片直接跳过，不读入内存
  const { value: html } = await mammoth.convertToHtml(
    { arrayBuffer: buf },
    { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) },
  )
  return htmlToText(html)
}

/** 把 mammoth 生成的 HTML 转成带结构标记的纯文本：# 标题、- 列表项、| 分隔的表格行 */
function htmlToText(html: string): string {
  const body = new DOMParser().parseFromString(html, 'text/html').body
  // 脚注 / 尾注：正文里的引用角标（[1]）和脚注末尾的返回箭头（↑）都去掉——既是噪音，又会和知识库回答的 [n] 引用编号混淆
  body
    .querySelectorAll('a[href^="#footnote-ref"], a[href^="#endnote-ref"], sup > a[href^="#footnote"], sup > a[href^="#endnote"]')
    .forEach((a) => (a.closest('sup') ?? a).remove())
  // 软换行（Shift+Enter）在 HTML 里是 <br>，textContent 会把它吞掉导致前后文字粘连
  body.querySelectorAll('br').forEach((br) => br.replaceWith('\n'))

  const out: string[] = []
  const text = (el: Element | Node) =>
    (el.textContent ?? '')
      .replace(/[ \t ]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .trim()
  const BLOCK = /^(P|UL|OL|TABLE|H[1-6]|DIV|BLOCKQUOTE)$/
  const walk = (el: Element) => {
    for (const c of Array.from(el.children)) {
      const tag = c.tagName
      if (/^H[1-6]$/.test(tag)) out.push(`${'#'.repeat(Number(tag[1]))} ${text(c)}`)
      else if (tag === 'P') out.push(text(c))
      else if (tag === 'LI') {
        // 列表项只取自己的行内文字；里面的段落、子列表、表格交给 walk 处理（否则脚注这种 <li><p>…</p></li> 会输出两遍）
        const own = text({
          textContent: Array.from(c.childNodes)
            .filter((n) => !(n instanceof Element && BLOCK.test(n.tagName)))
            .map((n) => n.textContent ?? '')
            .join(''),
        } as Node)
        if (own) out.push(`- ${own}`)
        walk(c)
      } else if (tag === 'TABLE') {
        for (const tr of Array.from(c.querySelectorAll('tr'))) {
          out.push(Array.from(tr.children).map(text).join(' | '))
        }
        out.push('')
      } else walk(c)
    }
  }
  walk(body)
  return out
    .filter((l, i, arr) => l || (i > 0 && arr[i - 1]))
    .join('\n')
    .trim()
}

// ---------------------------------------------------------------- PDF

/**
 * 页数达到这个值才开多线程：每个线程都要重新解析文档结构和字体，有固定开销。
 * 实测 14 页、1 MB 的论文：单线程 558 ms，强制 4 线程 741 ms（反而更慢），所以只对长文档启用
 */
const PARALLEL_MIN_PAGES = 40
/** 每个线程一次领取的连续页数：连续的页往往共用字体，缓存更容易命中 */
const PAGES_PER_TAKE = 4

export async function parsePdf(
  file: File,
  opts: { onProgress?: ParseProgress; minPagesForParallel?: number } = {},
): Promise<string> {
  const pdfjs = await import('pdfjs-dist')
  const { default: workerSrc } = await import('pdfjs-dist/build/pdf.worker.min.mjs?url')
  // pdf.js 的主 API 必须留在主线程，它自己会为每个文档开独立的 Worker
  pdfjs.GlobalWorkerOptions.workerSrc = workerSrc
  const vendor = `${import.meta.env.BASE_URL}vendor/pdfjs/`
  const origin = self.location.origin
  const bytes = new Uint8Array(await file.arrayBuffer())

  const workers: InstanceType<typeof pdfjs.PDFWorker>[] = []
  const tasks: ReturnType<typeof pdfjs.getDocument>[] = []
  const open = () => {
    // 不传 port 时，每个 PDFWorker 都会新建一个独立的 Web Worker（独立线程）
    const worker = new pdfjs.PDFWorker()
    workers.push(worker)
    const task = pdfjs.getDocument({
      // getDocument 会把传入的 buffer 转移给 Worker（原数组被清空），所以每个线程都给一份拷贝
      data: bytes.slice(),
      worker,
      // 三项都是 http(s) 地址时，pdf.js 让 Worker 自己去取字符映射表和字体，不再经过主线程转发
      cMapUrl: new URL(`${vendor}cmaps/`, origin).href,
      cMapPacked: true,
      standardFontDataUrl: new URL(`${vendor}standard_fonts/`, origin).href,
      wasmUrl: new URL(`${vendor}wasm/`, origin).href,
      verbosity: 0,
    })
    tasks.push(task)
    return task.promise
  }

  try {
    const first = await open()
    const numPages = first.numPages
    const minPages = opts.minPagesForParallel ?? PARALLEL_MIN_PAGES
    const threads = numPages >= minPages ? Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 2)) : 1
    // 额外的线程开不起来也没关系，用能用的那些继续
    const extra = await Promise.allSettled(Array.from({ length: threads - 1 }, open))
    const docs = [first, ...extra.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))]

    const pages = new Array<string>(numPages).fill('')
    let next = 1
    let done = 0
    let failed = 0
    opts.onProgress?.({ done: 0, total: numPages, unit: '页' })
    await Promise.all(
      docs.map(async (doc) => {
        while (next <= numPages) {
          const from = next
          next += PAGES_PER_TAKE
          for (let p = from; p < Math.min(from + PAGES_PER_TAKE, numPages + 1); p++) {
            // 单页损坏只跳过这一页，不让整个文档失败
            try {
              const page = await doc.getPage(p)
              const content = await page.getTextContent()
              let s = ''
              for (const item of content.items) if ('str' in item) s += item.str + (item.hasEOL ? '\n' : '')
              pages[p - 1] = s
              page.cleanup()
            } catch (e) {
              failed++
              console.warn(`PDF 第 ${p} 页解析失败，已跳过`, e)
            }
            opts.onProgress?.({ done: ++done, total: numPages, unit: '页' })
          }
        }
      }),
    )
    if (numPages > 0 && failed === numPages) throw new Error(`「${file.name}」所有页面都无法解析，文件可能已损坏`)

    // 扫描版检测：绝大多数页几乎没有文字时，抽查其中一页是否只有图片
    const nearlyEmpty = (s: string) => s.replace(/\s+/g, '').length < 10
    const emptyPages = pages.filter(nearlyEmpty).length
    if (numPages > 0 && emptyPages / numPages > 0.8) {
      const idx = pages.findIndex(nearlyEmpty)
      if (idx >= 0) {
        const ops = await (await first.getPage(idx + 1)).getOperatorList()
        const IMAGE_OPS = new Set([
          pdfjs.OPS.paintImageXObject,
          pdfjs.OPS.paintInlineImageXObject,
          pdfjs.OPS.paintImageMaskXObject,
          pdfjs.OPS.paintImageXObjectRepeat,
          pdfjs.OPS.paintInlineImageXObjectGroup,
        ])
        if (ops.fnArray.some((f) => IMAGE_OPS.has(f))) {
          throw new Error(`「${file.name}」是扫描版 PDF（页面是图片，没有文字层），暂不支持 OCR 识别`)
        }
      }
    }
    return pages.join('\n\n')
  } finally {
    // PDFDocumentProxy 在 pdf.js 6 里没有 destroy()；显式创建的 PDFWorker 也要单独销毁
    await Promise.allSettled(tasks.map((t) => t.destroy()))
    workers.forEach((w) => w.destroy())
  }
}
