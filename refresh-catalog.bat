@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set PY=C:\Users\YourName\AppData\Local\Programs\Python\Python313\python.exe
if not exist "%PY%" (
  where python >nul 2>&1 && set PY=python
)

echo ============================================
echo  重扫本机智能体 + 技能索引（更新下拉框）
echo ============================================
echo.

echo [1/5] 重建技能索引（全量，约 1 分钟）...
"%PY%" "_scan\build_skills_inventory.py" --limit 0 --full-index
if errorlevel 1 echo    ! 技能索引重建有报错，继续

if exist "_scan\build_agents.py" (
  echo [2/5] 深度扫描：注册表 + 开始菜单 + Programs + PATH + IDE 扩展 ...
  "%PY%" "_scan\build_agents.py" >nul 2>&1
  if errorlevel 1 echo    ! 深度扫描有报错，继续用已有结果
) else (
  echo [2/5] 跳过深度扫描（脚本缺失）
)

echo [3/5] 扫描开始菜单 / 注册表 / PATH 命令 ...
powershell -NoProfile -ExecutionPolicy Bypass -File "_scan\probe_v2.ps1" >nul 2>&1

echo [4/5] 合并证据 + 校验 exe 是否真实存在 ...
"%PY%" "_scan\build_final_catalog.py"

echo [5/5] 实测 CLI 可执行性（--version）...
"%PY%" "_scan\probe_cli.py"
"%PY%" "_scan\build_final_catalog.py" >nul 2>&1

echo.
echo 完成。回到接力台页面，点右上角「重扫目录」即可看到新的下拉框。
echo 明细见 _scan\catalog_report.md
echo.
pause
