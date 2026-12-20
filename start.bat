@echo off
:: Dev mode: backend (127.0.0.1:8000, SIGHTLINE_DEV=1 exposes /dev/token) + Vite frontend (:5173)
chcp 65001 > nul

echo.
echo ==========================================
echo    Sightline - Dev Mode
echo ==========================================
echo.

echo [+] Launching Backend (127.0.0.1:8000)...
start "Sightline Backend" cmd /k "cd backend && set SIGHTLINE_DEV=1 && uv run python main.py"

echo [+] Launching Frontend (http://localhost:5173)...
start "Sightline Frontend" cmd /k "cd frontend && pnpm dev"

echo.
echo    - Backend: http://127.0.0.1:8000 (token in backend\index_data\.token)
echo    - Frontend: http://localhost:5173
echo    - Desktop app: run "pnpm dev" in the repo root (tauri dev)
echo.
pause
