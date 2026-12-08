# Quick health-check for WeCoWorker local backend, Cloudflare Tunnel, and https://coworker.weaid.ai
# Usage: powershell -ExecutionPolicy Bypass -File scripts/status_wecoworker.ps1
$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent $PSScriptRoot
& (Join-Path $root ".venv\Scripts\python.exe") -c "
import httpx, os, json
from pathlib import Path

tok_file = Path(os.environ.get('APPDATA', '')) / 'coworker' / 'remote-api.token'
tok = tok_file.read_text(encoding='utf-8').strip() if tok_file.is_file() else ''
hdr = {'X-OpenWorker-Token': tok, 'X-Cloudflare-User-Email': 'happytalkman@gmail.com'}

res = {}
try:
    r = httpx.get('http://127.0.0.1:8765/v1/cloud/status', headers=hdr, timeout=5.0)
    d = r.json()
    res['local_backend'] = f'OK ({r.status_code})'
    res['account'] = d.get('account')
    res['openrouter_credits_usd'] = d.get('openrouter_credits_remaining')
except Exception as e:
    res['local_backend'] = f'DOWN ({e})'

try:
    r = httpx.get('https://api-coworker.weaid.ai/v1/settings', headers=hdr, timeout=8.0)
    d = r.json()
    res['tunnel_api'] = f'OK ({r.status_code})'
    res['default_model'] = d.get('model')
    res['generative_ui'] = d.get('generative_ui')
except Exception as e:
    res['tunnel_api'] = f'DOWN ({e})'

try:
    r = httpx.get('https://coworker.weaid.ai/', follow_redirects=False, timeout=8.0)
    res['prod_access_gate'] = f'OK (HTTP {r.status_code} -> Access)' if r.status_code == 302 else f'HTTP {r.status_code}'
except Exception as e:
    res['prod_access_gate'] = f'ERR ({e})'

print(json.dumps(res, ensure_ascii=False, indent=2))
"
