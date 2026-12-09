/**
 * 入口：创建应用、安装测试 API（window.__upv）、处理 ?url= 参数。
 */

import { App } from './app.js';

function start() {
  const root = document.getElementById('app');
  const app = new App(root);
  app.installTestApi();
  const params = new URLSearchParams(location.search);
  const url = params.get('url');
  if (url) app.loadUrl(url).catch(err => app.reportError('loadUrl', err));
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
else start();
