import { MessageSquare, Pencil, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { MAX_TITLE_LENGTH, type Conversation } from '../lib/conversations'

/**
 * 左侧会话列表里的一项。鼠标移上去显示「改名」「删除」按钮；
 * 点铅笔或双击标题进入改名，Enter / 点别处保存，Esc 取消。
 */
export function ConversationItem({
  conv,
  active,
  busy,
  onSelect,
  onRename,
  onRemove,
}: {
  conv: Conversation
  active: boolean
  /** 正在生成回答：不能切换、不能删除（改名不受影响） */
  busy: boolean
  onSelect: () => void
  onRename: (title: string) => void
  onRemove: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(conv.title)
  const inputRef = useRef<HTMLInputElement>(null)
  /** 本次编辑已经保存或取消：防止 Enter/Esc 之后输入框卸载触发的 blur 再保存一次 */
  const finishedRef = useRef(false)

  useEffect(() => {
    if (!editing) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [editing])

  const startEdit = () => {
    finishedRef.current = false
    setDraft(conv.title)
    setEditing(true)
  }

  const finish = (save: boolean) => {
    if (finishedRef.current) return
    finishedRef.current = true
    setEditing(false)
    const title = draft.replace(/\s+/g, ' ').trim()
    if (save && title && title !== conv.title) onRename(title)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // 中文输入法选字时按的 Enter 不算保存
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter') {
      e.preventDefault()
      finish(true)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      finish(false)
    }
  }

  const actionClass = `${editing ? 'hidden' : 'hidden group-hover:block [@media(hover:none)]:block'} shrink-0 text-zinc-400 disabled:cursor-not-allowed disabled:opacity-40`

  return (
    <div
      onClick={() => !editing && onSelect()}
      className={`group mb-0.5 flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-sm ${
        active
          ? 'bg-zinc-200/80 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100'
          : 'text-zinc-600 hover:bg-zinc-200/50 dark:text-zinc-400 dark:hover:bg-zinc-800/50'
      }`}
    >
      <MessageSquare size={14} className="shrink-0 opacity-60" />
      {editing ? (
        <input
          ref={inputRef}
          value={draft}
          maxLength={MAX_TITLE_LENGTH}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          onBlur={() => finish(true)}
          onClick={(e) => e.stopPropagation()}
          aria-label="对话名称"
          className="min-w-0 flex-1 rounded border border-indigo-400 bg-white px-1.5 py-0.5 text-sm text-zinc-900 outline-none ring-2 ring-indigo-500/20 dark:bg-zinc-950 dark:text-zinc-100"
        />
      ) : (
        <span
          className="flex-1 truncate"
          title={`${conv.title}\n双击改名`}
          onDoubleClick={(e) => {
            e.stopPropagation()
            startEdit()
          }}
        >
          {conv.title}
        </span>
      )}
      <button
        onClick={(e) => {
          e.stopPropagation()
          startEdit()
        }}
        title="改名"
        aria-label="改名"
        className={`${actionClass} hover:text-indigo-500`}
      >
        <Pencil size={13} />
      </button>
      <button
        onClick={(e) => {
          e.stopPropagation()
          if (busy) return
          if (confirm(`删除对话「${conv.title}」？`)) onRemove()
        }}
        disabled={busy}
        title={busy ? '生成中，结束后才能删除' : '删除对话'}
        aria-label="删除对话"
        className={`${actionClass} hover:text-red-500`}
      >
        <Trash2 size={13} />
      </button>
    </div>
  )
}
