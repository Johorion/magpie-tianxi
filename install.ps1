# 安装 magpie-tianxi：把插件复制到纯 ASCII 路径后再装（magpie 宿主在中文路径下编译会失败）。
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Dest E:\magpie-plugins\magpie-tianxi
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -NoLogin
param(
    [string]$Dest = 'D:\magpie-plugins\magpie-tianxi',
    [switch]$NoLogin
)

$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path

if ($Dest -match '[^\x00-\x7F]') {
    Write-Host "目标路径含非 ASCII 字符，magpie 插件宿主会在编译时失败：$Dest" -ForegroundColor Yellow
    Write-Host "请换纯英文路径，例如 D:\magpie-plugins\magpie-tianxi" -ForegroundColor Yellow
    exit 1
}

New-Item -ItemType Directory -Force -Path $Dest | Out-Null
Copy-Item (Join-Path $src 'index.mjs') $Dest -Force
Copy-Item (Join-Path $src 'tianxi-core.mjs') $Dest -Force
Copy-Item (Join-Path $src 'package.json') $Dest -Force
Copy-Item (Join-Path $src 'README.md') $Dest -Force
Copy-Item (Join-Path $src 'LICENSE') $Dest -Force
Copy-Item (Join-Path $src 'icon.png') $Dest -Force

Write-Host "插件已复制到 $Dest"
magpie plugin add $Dest
if (-not $NoLogin) {
    Write-Host '接下来选择登录方式：1 = 本机浏览器/客户端登录态（推荐）'
    magpie plugin login tianxi
}
Write-Host '完成。用 magpie quota 看额度，magpie provider test tianxi 测请求。'