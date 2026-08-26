$ErrorActionPreference = "Stop"

if (-not $env:N8N_URL) {
    $env:N8N_URL = "https://n8n.pupuia.com"
}

if (-not $env:N8N_API_KEY) {
    Write-Host "Defini primero N8N_API_KEY en esta terminal:" -ForegroundColor Yellow
    Write-Host '$env:N8N_API_KEY="TU_API_KEY"' -ForegroundColor Yellow
    exit 1
}

Write-Host "Probando $env:N8N_URL/api/v1/workflows?limit=1" -ForegroundColor Cyan

curl.exe -sS `
  "$env:N8N_URL/api/v1/workflows?limit=1" `
  -H "accept: application/json" `
  -H "X-N8N-API-KEY: $env:N8N_API_KEY"
