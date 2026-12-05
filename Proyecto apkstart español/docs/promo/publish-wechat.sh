#!/usr/bin/env bash
# Envía de un clic docs/promo/wechat-article.md al borrador de la cuenta oficial de WeChat
# Uso:
#   1) Define las variables de entorno WECHAT_APP_ID / WECHAT_APP_SECRET, o bien
#   2) escríbelas en $HOME/.baoyu-skills/.env (o en el archivo indicado por WECHAT_ENV_FILE)
# Requisito previo: en el panel de la cuenta oficial «Configuración básica → Lista blanca de IP» debe figurar la IP pública de este equipo
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

ENV_FILE="${WECHAT_ENV_FILE:-$HOME/.baoyu-skills/.env}"
EXTRA=()
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
  EXTRA+=(--env-file "$ENV_FILE")
fi

if [ -z "$WECHAT_APP_ID" ] || [ -z "$WECHAT_APP_SECRET" ]; then
  echo "Faltan credenciales: define WECHAT_APP_ID / WECHAT_APP_SECRET, o escríbelas en $ENV_FILE" >&2
  exit 1
fi

wenyan publish \
  "${EXTRA[@]}" \
  -f docs/promo/wechat-article.md \
  -t lapis -h solarized-light --no-footnote

echo "Enviado al borrador: inicia sesión en https://mp.weixin.qq.com → Gestión de contenido → Borrador, revisa y envía"
