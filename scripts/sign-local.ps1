#Requires -Version 5.1
<#
.SYNOPSIS
    Script opcional para generar un certificado local de firma de código
    y firmar lumina-glass.exe y/o el instalador NSIS en tu propio equipo.

.DESCRIPTION
    Este script aplica únicamente prácticas estándar de firma Authenticode.
    Un certificado auto-firmado solo tendrá confianza local si el usuario decide
    importarlo manualmente en su almacén personal de certificados de confianza.
    Para distribución pública se recomienda un certificado emitido por una CA.

.PARAMETER Subject
    Sujeto X.509 del certificado local (por defecto: CN=Lumina Glass Local Dev).

.PARAMETER ExePath
    Ruta al ejecutable release. Si no se especifica, usa src-tauri\target\release\lumina-glass.exe.

.PARAMETER BundleDir
    Carpeta del instalador NSIS. Si no se especifica, busca en src-tauri\target\release\bundle\nsis.

.PARAMETER TimestampUrl
    URL opcional de servidor de sellado de tiempo RFC 3161 (ej. http://timestamp.digicert.com).

.PARAMETER ExportCerPath
    Ruta opcional para exportar la clave pública (.cer) e inspeccionarla antes de confiar en ella.
#>
[CmdletBinding()]
param(
    [string]$Subject = "CN=Lumina Glass Local Dev",
    [string]$ExePath = "",
    [string]$BundleDir = "",
    [string]$TimestampUrl = "",
    [string]$ExportCerPath = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($ExePath)) {
    $ExePath = Join-Path $repoRoot "src-tauri\target\release\lumina-glass.exe"
}
if ([string]::IsNullOrWhiteSpace($BundleDir)) {
    $BundleDir = Join-Path $repoRoot "src-tauri\target\release\bundle\nsis"
}

function Find-SignTool {
    $cmd = Get-Command "signtool.exe" -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }
    $kitsRoot = Join-Path ${env:ProgramFiles(x86)} "Windows Kits\10\bin"
    if (Test-Path $kitsRoot) {
        $candidate = Get-ChildItem -Path $kitsRoot -Recurse -Filter "signtool.exe" -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match "\\x64\\signtool\.exe$" } |
            Sort-Object FullName -Descending |
            Select-Object -First 1
        if ($candidate) {
            return $candidate.FullName
        }
    }
    return $null
}

# 1. Buscar o crear el certificado local CodeSigning en Cert:\CurrentUser\My
$cert = Get-ChildItem -Path "Cert:\CurrentUser\My" -CodeSigningCert |
    Where-Object { $_.Subject -eq $Subject -and $_.NotAfter -gt (Get-Date).AddDays(7) } |
    Sort-Object NotAfter -Descending |
    Select-Object -First 1

if (-not $cert) {
    Write-Host "Creando certificado local auto-firmado: $Subject" -ForegroundColor Cyan
    $cert = New-SelfSignedCertificate `
        -Type CodeSigningCert `
        -Subject $Subject `
        -CertStoreLocation "Cert:\CurrentUser\My" `
        -HashAlgorithm SHA256 `
        -KeyAlgorithm RSA `
        -KeyLength 2048 `
        -NotAfter (Get-Date).AddYears(2)
} else {
    Write-Host "Reutilizando certificado existente: $($cert.Thumbprint)" -ForegroundColor Cyan
}

if (-not [string]::IsNullOrWhiteSpace($ExportCerPath)) {
    Export-Certificate -Cert $cert -FilePath $ExportCerPath -Force | Out-Null
    Write-Host "Certificado público exportado a: $ExportCerPath" -ForegroundColor Green
    Write-Host "Si deseas confiar localmente en él, impórtalo manualmente desde certmgr.msc en 'Entidades de certificación raíz de confianza' o 'Editores de confianza'." -ForegroundColor Yellow
}

# 2. Localizar signtool.exe (Windows SDK)
$signTool = Find-SignTool
if (-not $signTool) {
    throw "No se encontró signtool.exe. Instala Windows 10/11 SDK o usa Set-AuthenticodeSignature manualmente."
}
Write-Host "Usando signtool: $signTool" -ForegroundColor Cyan

# 3. Recopilar artefactos a firmar
$targets = @()
if (Test-Path $ExePath) {
    $targets += (Resolve-Path $ExePath).Path
} else {
    Write-Warning "No se encontró el ejecutable en: $ExePath"
}

if (Test-Path $BundleDir) {
    $installers = Get-ChildItem -Path $BundleDir -Filter "*.exe" -File -ErrorAction SilentlyContinue
    foreach ($inst in $installers) {
        $targets += $inst.FullName
    }
}

if ($targets.Count -eq 0) {
    throw "No hay binarios para firmar. Compila primero la versión release."
}

# 4. Firmar con SHA-256
foreach ($file in $targets) {
    Write-Host "Firmando: $file" -ForegroundColor Cyan
    $argsList = @("sign", "/sha1", $cert.Thumbprint, "/fd", "SHA256")
    if (-not [string]::IsNullOrWhiteSpace($TimestampUrl)) {
        $argsList += @("/tr", $TimestampUrl, "/td", "SHA256")
    }
    $argsList += $file

    & $signTool @argsList
    if ($LASTEXITCODE -ne 0) {
        throw "signtool falló (código $LASTEXITCODE) al firmar $file"
    }

    $sig = Get-AuthenticodeSignature -FilePath $file
    Write-Host "Estado Authenticode: $($sig.Status) - $($sig.SignerCertificate.Thumbprint)" -ForegroundColor Green
}

Write-Host "Proceso de firma local completado." -ForegroundColor Green
