"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  deleteConversation,
  listConversations,
  loadMessages,
  newId,
  renameConversation,
  saveConversation,
} from "@/lib/conversations";
import { DEFAULT_KB, kbApi, type Health, type KbDocument, type KbInfo, type RagUIMessage } from "@/lib/rag";
import { ChatView } from "./ChatView";
import { SidebarIcon } from "./icons";
import { Sidebar } from "./Sidebar";

const MODEL_KEY = "rag.model";
const KB_KEY = "rag.kb";

function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

/** 当前打开的会话：每个会话固定在一个知识库里问答 */
type Active = { id: string; messages: RagUIMessage[]; kb: string };

/** 整个应用只在浏览器渲染（page.tsx 用 ssr:false 引入），所以这里可以直接读 localStorage */
export default function App() {
  const [conversations, setConversations] = useState(listConversations);
  const [storedKb, setStoredKb] = useState(() => readPref(KB_KEY) || DEFAULT_KB);
  const [active, setActive] = useState<Active>(() => ({ id: newId(), messages: [], kb: storedKb }));
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth >= 768);
  const [preferredModel, setPreferredModel] = useState(() => readPref(MODEL_KEY));
  const [health, setHealth] = useState<Health | null>(null);
  const [kbs, setKbs] = useState<KbInfo[] | null>(null);
  const [docs, setDocs] = useState<{ kb: string; list: KbDocument[] } | null>(null);
  const [docsVersion, setDocsVersion] = useState(0);

  // 知识库列表加载后，已经被删掉的知识库（比如在别的窗口删的）一律当默认知识库。
  // 注意列表可能过期（别的标签页刚建了知识库）：凡是遇到列表里没有的 id，都会先重新拉一次列表（见下面），
  // 而且保存会话时记的是会话原本的知识库（active.kb），不会因为列表过期把它改成默认知识库
  const valid = useCallback((id: string) => (kbs && !kbs.some((k) => k.id === id) ? DEFAULT_KB : id), [kbs]);
  const kb = valid(storedKb);
  const chatKb = valid(active.kb);
  const kbDocs = docs?.kb === kb ? docs.list : [];

  /** 重新拉后端状态和知识库列表；返回最新的列表（后端不在线时返回 null） */
  const refreshKbs = useCallback(async (): Promise<KbInfo[] | null> => {
    try {
      const h: Health = await fetch("/api/health").then((r) => r.json());
      setHealth(h);
      if (h.ok) {
        const res = await fetch("/api/kbs");
        if (res.ok) {
          const list: KbInfo[] = await res.json();
          setKbs(list);
          return list;
        }
      }
    } catch {
      setHealth({ ok: false });
    }
    return null;
  }, []);

  /** 上传 / 删除文档、增删改知识库之后：刷新知识库列表（切片数）和当前知识库的文档 */
  const onKbChanged = useCallback(() => {
    refreshKbs();
    setDocsVersion((v) => v + 1);
  }, [refreshKbs]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 首次加载拉取后端状态
    refreshKbs();
  }, [refreshKbs]);

  // 后端没就绪（比如还在加载向量模型）时每 3 秒重试
  useEffect(() => {
    if (health?.ok !== false) return;
    const timer = setTimeout(refreshKbs, 3000);
    return () => clearTimeout(timer);
  }, [health, refreshKbs]);

  // 切回这个标签页时：别的标签页可能新建 / 删除了知识库、新增了会话，重新读一遍
  useEffect(() => {
    let last = 0;
    const onFocus = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < 1000) return; // focus 和 visibilitychange 常常一起来
      last = Date.now();
      refreshKbs();
      setConversations(listConversations());
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [refreshKbs]);

  // 会话记录里出现了列表里没有的知识库（多半是别的标签页刚建的）：重新拉一次列表再判断，不直接当成已删除。
  // 每个 id 只查一次，已经删掉的知识库不会反复请求
  const checkedKbs = useRef(new Set<string>());
  useEffect(() => {
    if (!kbs) return;
    const unknown = conversations
      .map((c) => c.kb)
      .filter((id): id is string => !!id && id !== DEFAULT_KB && !kbs.some((k) => k.id === id) && !checkedKbs.current.has(id));
    if (!unknown.length) return;
    unknown.forEach((id) => checkedKbs.current.add(id));
    refreshKbs();
  }, [conversations, kbs, refreshKbs]);

  // 当前知识库的文档列表（切换知识库、上传 / 删除文档后重新拉取）
  const online = health?.ok === true;
  useEffect(() => {
    if (!online) return;
    let alive = true;
    fetch(`${kbApi(kb)}/documents`)
      .then((r) => (r.ok ? r.json() : []))
      .then((list: KbDocument[]) => alive && setDocs({ kb, list }))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [kb, online, docsVersion]);

  const models = health?.models?.length ? health.models : ["deepseek-chat", "deepseek-reasoner"];
  const model = preferredModel && models.includes(preferredModel) ? preferredModel : (health?.llm ?? models[0]);
  const changeModel = (m: string) => {
    setPreferredModel(m);
    writePref(MODEL_KEY, m);
  };

  const isMobile = () => window.innerWidth < 768;
  const newChat = useCallback(() => {
    setActive({ id: newId(), messages: [], kb });
    if (isMobile()) setSidebarOpen(false);
  }, [kb]);

  /** 切换知识库：之后的提问都在新知识库里检索，所以开一个新对话。info：刚新建的知识库，先放进列表，不用等刷新 */
  const switchKb = (id: string, info?: KbInfo) => {
    if (info) setKbs((list) => (list && !list.some((k) => k.id === info.id) ? [...list, info] : list));
    if (id === kb && id === chatKb) return;
    setStoredKb(id);
    writePref(KB_KEY, id);
    setActive({ id: newId(), messages: [], kb: id });
  };

  /** 打开旧会话：当前知识库跟着切到这个会话的知识库（已删除或老会话没记录的，用默认知识库） */
  const openSeq = useRef(0);
  const openChat = async (id: string) => {
    if (isMobile()) setSidebarOpen(false);
    if (id === active.id) return;
    const seq = ++openSeq.current;
    const own = conversations.find((c) => c.id === id)?.kb ?? DEFAULT_KB;
    let list = kbs;
    // 本页的列表里没有它：可能是别的标签页刚建的，先重新拉一次；拉到的最新列表里也没有，才算已删除
    if (list && own !== DEFAULT_KB && !list.some((k) => k.id === own)) list = (await refreshKbs()) ?? list;
    if (seq !== openSeq.current) return; // 等待期间又点了别的会话
    const target = !list || list.some((k) => k.id === own) ? own : DEFAULT_KB;
    if (target !== storedKb) {
      setStoredKb(target);
      writePref(KB_KEY, target);
    }
    // 会话本身记的知识库保持不变（own）；实际检索用哪个由 valid(active.kb) 决定
    setActive({ id, messages: loadMessages(id), kb: own });
  };

  // 删掉的会话：它的 ChatView 卸载时还会尝试保存一次，不能再把它写回去
  const deleted = useRef(new Set<string>());
  const onPersist = useCallback((id: string, messages: RagUIMessage[], convKb: string) => {
    if (deleted.current.has(id)) return;
    setConversations(saveConversation(id, messages, convKb));
  }, []);

  const title = conversations.find((c) => c.id === active.id)?.title ?? "新对话";
  const kbName = (id: string) => kbs?.find((k) => k.id === id)?.name ?? (id === DEFAULT_KB ? "默认知识库" : id);

  return (
    <div className="flex h-full">
      <Sidebar
        open={sidebarOpen}
        onToggle={() => setSidebarOpen(!sidebarOpen)}
        conversations={conversations}
        activeId={active.id}
        onSelect={openChat}
        onNew={newChat}
        onDelete={(id) => {
          deleted.current.add(id);
          setConversations(deleteConversation(id));
          if (id === active.id) newChat();
        }}
        onRename={(id, t) => setConversations(renameConversation(id, t))}
        health={health}
        kbs={kbs}
        kb={kb}
        onKbSwitch={switchKb}
        docs={kbDocs}
        onKbChanged={onKbChanged}
      />
      <ChatView
        key={active.id}
        id={active.id}
        initialMessages={active.messages}
        title={title}
        headerLeft={
          !sidebarOpen && (
            <button onClick={() => setSidebarOpen(true)} aria-label="展开侧栏" title="展开侧栏" className="rounded-md p-1.5 text-muted hover:bg-hover">
              <SidebarIcon />
            </button>
          )
        }
        health={health}
        kb={chatKb}
        saveKb={active.kb}
        kbName={kbName(chatKb)}
        docs={chatKb === kb ? kbDocs : []}
        model={model}
        models={models}
        onModelChange={changeModel}
        onPersist={onPersist}
        onNewChat={newChat}
        onKbChanged={onKbChanged}
      />
    </div>
  );
}
