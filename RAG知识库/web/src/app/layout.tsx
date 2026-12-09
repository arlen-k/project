import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "本地 RAG 知识库",
  description: "LangChain + DeepSeek + BGE-M3 + Chroma",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="zh-CN" className="h-full antialiased">
      <body className="h-full">{children}</body>
    </html>
  );
}
