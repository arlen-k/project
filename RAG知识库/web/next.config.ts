import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  devIndicators: false, // 隐藏开发模式左下角悬浮的 Next.js "N" 按钮（报错时仍会弹出错误提示）
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    // 经过 proxy.ts（登录检查）的请求体，Next 最多缓存这么多，超出的部分会被直接截掉（默认只有 10MB，
    // 大文件上传会被截断、后端解析失败）。请求体会在内存里多存几份，不要设得太大；
    // 改这个值时同步改 src/lib/upload.ts 的 MAX_UPLOAD_MB（要比它小一些，留出表单编码的余量）
    proxyClientMaxBodySize: "100mb",
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
