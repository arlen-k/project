#!/usr/bin/env python3
"""本地测试服务器（仅用 Python 标准库，只监听 127.0.0.1）。

    py serve.py [资源包路径] [--port 8765]

    /                    → unitypackage-viewer.html
    /pkg.unitypackage    → 命令行给出的资源包（带 Content-Length，分块流式发送）

浏览器打开 http://127.0.0.1:<端口>/?url=/pkg.unitypackage 即可自动加载。
平时使用不需要这个服务器：直接双击 unitypackage-viewer.html 再拖入文件即可。
"""

import argparse
import http.server
import os
import socketserver
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
HTML = os.path.join(HERE, "unitypackage-viewer.html")
CHUNK = 1024 * 1024


def make_handler(pkg_path):
    class Handler(http.server.BaseHTTPRequestHandler):
        server_version = "upv-serve/1.0"

        def log_message(self, fmt, *args):  # 简洁日志
            sys.stderr.write("[serve] %s %s\n" % (self.address_string(), fmt % args))

        def _send_file(self, path, ctype, head_only):
            try:
                size = os.path.getsize(path)
                f = open(path, "rb")
            except OSError:
                self.send_error(404, "Not Found")
                return
            with f:
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                if head_only:
                    return
                try:
                    while True:
                        buf = f.read(CHUNK)
                        if not buf:
                            break
                        self.wfile.write(buf)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    pass  # 浏览器取消下载

        def _route(self, head_only):
            path = self.path.split("?", 1)[0].split("#", 1)[0]
            if path in ("/", "/index.html", "/unitypackage-viewer.html"):
                self._send_file(HTML, "text/html; charset=utf-8", head_only)
            elif path == "/pkg.unitypackage" and pkg_path:
                self._send_file(pkg_path, "application/octet-stream", head_only)
            else:
                self.send_error(404, "Not Found")

        def do_GET(self):
            self._route(False)

        def do_HEAD(self):
            self._route(True)

    return Handler


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    ap = argparse.ArgumentParser(description="unitypackage-viewer 本地测试服务器（只监听 127.0.0.1）")
    ap.add_argument("package", nargs="?", help="要在 /pkg.unitypackage 提供的 .unitypackage 文件")
    ap.add_argument("port_pos", nargs="?", type=int, help=argparse.SUPPRESS)
    ap.add_argument("--port", type=int, default=None, help="端口（默认 8765）")
    args = ap.parse_args()
    port = args.port or args.port_pos or 8765
    pkg = os.path.abspath(args.package) if args.package else None
    if pkg and not os.path.isfile(pkg):
        ap.error("找不到文件：%s" % pkg)
    if not os.path.isfile(HTML):
        ap.error("找不到 %s，请先运行 node build.mjs" % HTML)
    httpd = Server(("127.0.0.1", port), make_handler(pkg))
    print("已启动：http://127.0.0.1:%d/" % port + ("?url=/pkg.unitypackage" if pkg else ""), flush=True)
    if pkg:
        print("资源包：%s（%.1f MB）" % (pkg, os.path.getsize(pkg) / 1048576), flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
