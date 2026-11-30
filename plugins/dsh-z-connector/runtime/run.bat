@echo off
cd /d "%~dp0"
if defined DSH_HOME set "DSH_Z_CONNECTOR_EMBED_DISCOVERY=%DSH_HOME%\dsh-z-connector\embedding-service.json"
set "DSH_Z_CONNECTOR_EMBED_PORT=18765"
set "DSH_Z_CONNECTOR_EMBED_DEFAULT_MODEL=bge-m3"
node embedding-service.mjs > service.log 2>&1
