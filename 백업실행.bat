@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem 배액 앱 데이터 백업 (읽기 전용) - Firebase 서비스계정 키로 읽음
rem 계정까지 포함하려면: node backup_firestore.mjs --with-accounts
node backup_firestore.mjs
echo.
pause
