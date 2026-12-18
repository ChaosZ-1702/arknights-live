@echo off
chcp 65001 >nul
title Arknights Live Release Packager
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build-release.ps1"
