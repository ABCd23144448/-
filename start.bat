@echo off
chcp 65001 >nul
title WeChat Robot

cd /d "C:\Users\13079\weixin-claude-bridge"

set API_KEY=YOUR_API_KEY_HERE
set API_TYPE=openai
set API_BASE_URL=https://api.deepseek.com/v1
set LLM_MODEL=deepseek-chat

echo ========================================
echo   WeChat x AI Robot
echo   Starting...
echo ========================================
echo.
echo Scan QR code with WeChat to login.
echo Keep this window open while running.
echo.

node index.js

echo.
echo Robot stopped.
pause
