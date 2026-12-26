#!/bin/sh
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
node "$SCRIPT_DIR/bin/dsh-plugin-bisect.mjs" --setup
STATUS=$?
if [ "$STATUS" -ne 0 ]; then
  printf "\n按回车键关闭窗口..."
  read -r _
fi
exit "$STATUS"
