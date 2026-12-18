﻿﻿# 将已跟踪的运行文件打包，包含 PDF 与离线 OCR 依赖。需要 Git、Node.js 和 PowerShell 5.1+。
# 用法：powershell -NoProfile -File scripts\pack-extension.ps1
param()

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$entries = @(node (Join-Path $PSScriptRoot 'privacy-scan.mjs') --runtime)
if ($LASTEXITCODE -ne 0 -or $entries.Count -eq 0) {
  throw '运行文件检查失败，未生成新包。'
}

Add-Type -AssemblyName System.IO.Compression
$buffer = [System.IO.MemoryStream]::new()
$sha = [System.Security.Cryptography.SHA256]::Create()
try {
  $archive = [System.IO.Compression.ZipArchive]::new($buffer, [System.IO.Compression.ZipArchiveMode]::Create, $true)
  try {
    foreach ($row in $entries) {
      if ($row -cnotmatch '^([a-f0-9]{64}) ([a-zA-Z0-9_./-]+)$') { throw '运行文件清单格式错误。' }
      $expected = $Matches[1]
      $name = $Matches[2]
      $bytes = [System.IO.File]::ReadAllBytes((Join-Path $root $name))
      # 读取一次，校验和压缩使用同一份字节，避免把检查后才发生的改动打入包中。
      if ([BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '') -ne $expected) {
        throw "检查后文件已改变，请重新打包：$name"
      }
      if ($name -ceq 'manifest.json') {
        $manifest = [System.Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
        $version = $manifest.version
        if ($version -notmatch '^[0-9]+(\.[0-9]+){0,3}$') { throw '版本号无效。' }
      }
      $entry = $archive.CreateEntry($name)
      # 不把本机文件时间或绝对路径写入 ZIP。
      $entry.LastWriteTime = [DateTimeOffset]::new(2000, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
      $stream = $entry.Open()
      try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    }
  } finally { $archive.Dispose() }

  if (-not $version) { throw '缺少版本号。' }
  $dist = Join-Path $root 'dist'
  New-Item -ItemType Directory -Force -Path $dist | Out-Null
  if ((Get-Item -LiteralPath $dist -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw '不能把包写入链接目录。'
  }
  $name = "rulebox-$version.zip"
  $out = Join-Path $dist $name
  if ((Test-Path -LiteralPath $out) -and ((Get-Item -LiteralPath $out -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw '不能覆盖链接文件。'
  }
  [System.IO.File]::WriteAllBytes($out, $buffer.ToArray())
  Write-Host "已生成 dist/$name，共 $($entries.Count) 个运行文件。"
} finally {
  $sha.Dispose()
  $buffer.Dispose()
}
