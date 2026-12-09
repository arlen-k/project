import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = { title: "在线客服" };
export const viewport: Viewport = { width: "device-width", initialScale: 1, maximumScale: 1 };

export default function KefuLayout({ children }: { children: ReactNode }) {
  return children;
}
