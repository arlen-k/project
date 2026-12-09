# 停止 start.ps1 启动的两个服务：从监听端口的进程往上找到 "title RAG ..." 的 cmd 窗口，连同子进程一起结束。
$ports = 8000, 3000

foreach ($port in $ports) {
    $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $conn) { Write-Host "[跳过] 端口 $port 没有服务在运行"; continue }

    # 往上找启动它的 RAG 窗口（cmd /k title RAG ...），找不到就只结束监听端口的进程
    $target = $conn.OwningProcess
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$target"
    while ($proc) {
        if ($proc.Name -eq 'cmd.exe' -and $proc.CommandLine -match 'title RAG ') { $target = $proc.ProcessId; break }
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.ParentProcessId)"
    }
    taskkill /PID $target /T /F | Out-Null
    Write-Host "[停止] 端口 $port（PID $target）"
}
Write-Host '[完成] 服务已停止' -ForegroundColor Green
