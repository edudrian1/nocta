@echo off
cd /d "%~dp0"
start "Nocta API" cmd /k bacon api
bacon client
