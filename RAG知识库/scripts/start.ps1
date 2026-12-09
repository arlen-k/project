# 一键启动 RAG 项目：后端 FastAPI(8000) + 前端 Next.js(3000)，各开一个窗口。
# 用法：双击 rag\start.bat，或 powershell -File scripts\start.ps1 [-NoBrowser]
param([switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
$Root = Split-Path $PSScriptRoot -Parent
$Server = Join-Path $Root 'server'
$Web = Join-Path $Root 'web'
$ServerPort = 8000
$WebPort = 3000

function Write-Step($tag, $msg, $color = 'Cyan') { Write-Host "[$tag] " -ForegroundColor $color -NoNewline; Write-Host $msg }
function Test-Port($port) { [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }
# 服务窗口(cmd /k)里的程序是否还活着：程序崩溃后窗口会留着显示报错，但下面已经没有子进程了
function Test-Alive($window) {
    if (-not $window) { return $true }  # 不是本脚本启动的（已在运行），不检查
    [bool](Get-CimInstance Win32_Process -Filter "ParentProcessId=$($window.Id)" | Where-Object Name -ne 'conhost.exe')
}
# 返回 ok / exited / timeout
function Wait-Url($url, $seconds, $window) {
    for ($i = 0; $i -lt $seconds; $i++) {
        try { Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 5 | Out-Null; return 'ok' } catch {}
        if ($i -ge 3 -and -not (Test-Alive $window)) { return 'exited' }
        Start-Sleep 1
    }
    return 'timeout'
}
function Assert-Ready($result, $name, $title) {
    if ($result -eq 'ok') { Write-Step '就绪' $name; return }
    $why = if ($result -eq 'exited') { '启动失败，程序已退出' } else { '120 秒内没有就绪' }
    Write-Step '失败' "$name$why，请查看 `"$title`" 窗口里的报错" Red
    exit 1
}

# ---------- 环境检查 ----------
$python = Join-Path $Server '.venv\Scripts\python.exe'
if (-not (Test-Path $python)) {
    Write-Step '错误' '没有找到 server\.venv，请先在 server 目录执行：' Red
    Write-Host '    uv venv --python 3.12 .venv'
    Write-Host '    uv pip install --python .venv\Scripts\python.exe -r requirements.txt'
    exit 1
}
$check = & $python -c "import uvicorn, langchain" 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Step '错误' 'server\.venv 的 Python 运行不了：' Red
    Write-Host "    $check"
    Write-Host '    如果是 "No Python at ..."，说明虚拟环境指向的基础 Python 不存在，查看 server\.venv\pyvenv.cfg 里的 home 路径'
    exit 1
}
if (-not (Test-Path (Join-Path $Server '.env'))) {
    Write-Step '提示' '没有找到 server\.env，问答会报"未设置 DEEPSEEK_API_KEY"。请把 server\.env.example 复制为 server\.env 并填写 Key。' Yellow
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Step '错误' '没有找到 npm，请先安装 Node.js' Red
    exit 1
}
if (-not (Test-Path (Join-Path $Web 'node_modules'))) {
    Write-Step '安装' '首次运行，正在安装前端依赖...'
    Push-Location $Web; npm install; Pop-Location
}

# ---------- 后台登录密码：web\.env.local 的 ADMIN_PASSWORD（客户页面 /kefu 不需要登录）。没有就生成一个 ----------
$envLocal = Join-Path $Web '.env.local'
$hasPassword = (Test-Path $envLocal) -and (Select-String -Path $envLocal -Pattern '^\s*ADMIN_PASSWORD\s*=\s*\S' -Quiet)
if (-not $hasPassword) {
    $chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'.ToCharArray()
    $bytes = New-Object byte[] 12
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $password = -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
    $prefix = if (Test-Path $envLocal) { "`r`n" } else { '' }
    [System.IO.File]::AppendAllText($envLocal, "${prefix}ADMIN_PASSWORD=$password`r`n", (New-Object System.Text.UTF8Encoding $false))
    Write-Step '密码' "已生成后台登录密码：$password （保存在 web\.env.local，可以改，改完重启前端）" Green
}

# ---------- 启动两个服务（窗口标题用于 stop.ps1 识别） ----------
if (Test-Port $ServerPort) {
    Write-Step '跳过' "端口 $ServerPort 已被占用，后端可能已在运行" Yellow
} else {
    Write-Step '启动' "后端 FastAPI  http://localhost:$ServerPort"
    $serverWindow = Start-Process cmd -PassThru -WorkingDirectory $Server -ArgumentList '/k', "title RAG Server :$ServerPort && .venv\Scripts\python.exe -X utf8 -W ignore -m uvicorn api:app --app-dir src --port $ServerPort"
}
if (Test-Port $WebPort) {
    Write-Step '跳过' "端口 $WebPort 已被占用，前端可能已在运行" Yellow
} else {
    Write-Step '启动' "前端 Next.js  http://localhost:$WebPort"
    $webWindow = Start-Process cmd -PassThru -WorkingDirectory $Web -ArgumentList '/k', "title RAG Web :$WebPort && npm run dev -- --port $WebPort"
}

# ---------- 等就绪 ----------
Write-Step '等待' '服务启动中（加载向量模型可能要几十秒）...'
Assert-Ready (Wait-Url "http://127.0.0.1:$ServerPort/health" 120 $serverWindow) '后端' "RAG Server :$ServerPort"
Assert-Ready (Wait-Url "http://127.0.0.1:$WebPort" 120 $webWindow) '前端' "RAG Web :$WebPort"

if (-not $NoBrowser) { Start-Process "http://localhost:$WebPort" }
Write-Step '完成' "http://localhost:$WebPort    停止服务：运行 stop.bat 或关掉两个服务窗口" Green
Write-Step '提示' "后台需要登录（密码见 web\.env.local 的 ADMIN_PASSWORD）；客户页面 http://<本机IP>:$WebPort/kefu 不需要登录"
