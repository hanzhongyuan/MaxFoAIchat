#!/bin/sh
# Linux helper for this Compose stack. Only "init" can create a deployment.
set +x
set -eu
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
case "${1-}:$#" in
  init:1|up:1|link:1|start:1|stop:1) ;;
  publish:2)
    case "$2" in *[!a-z0-9.-]*|'') fail '请提供小写的完整域名。' ;; esac
    [ "${#2}" -le 253 ] && printf '%s\n' "$2" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$' ||
      fail '请检查域名，不需要填写协议、路径或端口。'
    export MAXFO_PUBLIC_DOMAIN="$2"
    ;;
  *) fail '用法：sh ops/cloud/maintenance.sh init|up|link|start|stop 或 publish 完整域名' ;;
esac
CDPATH='' cd "$(dirname "$0")/../.."
config_dir="${HOME:?请设置 HOME}/.config/maxfo-cloud"
config="$config_dir/compose.env"

# An explicit -f must never silently replace a custom stack or its database.
[ -z "${COMPOSE_FILE-}${MAXFO_DATABASE_URL-}${MAXFO_CLOUD_DB-}${MAXFO_CLOUD_DATA-}" ] &&
  [ -z "${PGHOST-}${PGDATABASE-}${PGUSER-}${PGPASSWORD-}${PGSERVICE-}${PGPORT-}" ] ||
  fail '检测到自定义部署或数据库设置，请沿用原部署命令及其配置。'
if [ "$1" = init ] || [ -e "$config" ] || [ -L "$config" ]; then
  [ -z "${MAXFO_PG_PASSWORD+x}${MAXFO_PG_OWNER+x}${MAXFO_PG_OWNER_PASSWORD+x}${COMPOSE_ENV_FILES+x}${COMPOSE_PROJECT_NAME+x}" ] ||
    fail '已有外部 Compose 配置，请使用原部署配置，勿与自动配置混用。'
  for file in .env ops/cloud/.env; do
    if [ -e "$file" ] || [ -L "$file" ]; then
      fail "检测到 $file，请使用原部署配置，勿与自动配置混用。"
    fi
  done
  [ ! -L "$config_dir" ] && [ ! -L "$config" ] || fail '自动配置目录和文件不能是符号链接。'
fi

if [ "$1" = init ]; then
  # Check the daemon before generating a password. A failed lookup is fatal.
  volumes=$(docker volume ls -q)
  containers=$(docker ps -aq --filter label=com.docker.compose.project=maxfo-cloud)
  if [ -n "$containers" ] || printf '%s\n' "$volumes" | grep -Eq '^maxfo-cloud_(database|objects|backups)$'; then
    fail '发现已有容器或数据卷，请核对原配置并使用 up。'
  fi
  if [ ! -f "$config" ]; then
    password=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
    owner_password=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
    [ "${#password}" = 64 ] && [ "${#owner_password}" = 64 ] && [ "$owner_password" != "$password" ] ||
      fail '无法生成数据库口令。'
    mkdir -p "$HOME/.config"
    mkdir -p "$config_dir"
    (set -C; printf 'MAXFO_PG_PASSWORD=%s\nMAXFO_PG_OWNER=maxfo_owner\nMAXFO_PG_OWNER_PASSWORD=%s\n' \
      "$password" "$owner_password" > "$config")
    unset password owner_password
    printf '请妥善保管数据库配置 %s\n' "$config"
  fi
fi

compose() {
  if [ -f "$config" ]; then set -- --env-file "$config" "$@"; fi
  docker compose -f ops/cloud/compose.yaml --profile maintenance "$@"
}

# Respect the resolved project name, including an existing installation's .env.
# Only the project name reaches the shell. Never print the rendered environment.
project=$(compose config --format yaml | sed -n 's/^name: \([a-z0-9][a-z0-9_-]*\)$/\1/p')
[ -n "$project" ] || fail '无法确认 Compose 项目，请检查原项目名及数据库配置。'
export COMPOSE_PROJECT_NAME="$project"
if [ "$1" = init ]; then
  [ "$project" = maxfo-cloud ] || fail '初始化只支持默认项目 maxfo-cloud。'
elif [ "$1" = up ] || [ "$1" = start ] || [ "$1" = publish ]; then
  docker volume inspect "${project}_database" "${project}_objects" >/dev/null ||
    fail '未找到原数据库和对象卷，请确认项目及 Docker 上下文。仅新机使用 init。'
fi

show_link() { compose exec -T maintenance node src/cloud/maintenance/main.ts link; }
case "$1" in
  link) show_link; exit ;;
  stop) compose stop maintenance; exit ;;
  publish)
    compose exec -T cloud node --input-type=module -e '
      const res = await fetch("http://127.0.0.1:3788/healthz", {signal:AbortSignal.timeout(5000)})
      if (!res.ok) process.exit(1)' ||
      fail '请先执行 start 并确认云服务正常。'
    compose --profile public up -d --no-deps https
    printf '已启动域名代理。证书签发后请核对 https://%s/healthz 和原客户端。\n' "$MAXFO_PUBLIC_DOMAIN"
    exit
    ;;
esac

if [ "$1" = init ]; then
  # Build before creating any database so a build failure leaves init retryable.
  compose up -d --build maintenance
else
  # Never recreate a running database just to open the maintenance UI.
  compose up -d --no-recreate --wait --wait-timeout 120 db
  if [ "$1" = start ]; then
    compose up -d --no-deps --build cloud
    compose exec -T cloud node --input-type=module -e '
      for (let i = 0; i < 30; i++) {
        const response = await fetch("http://127.0.0.1:3788/healthz", {signal:AbortSignal.timeout(2000)}).catch(() => null)
        if (response?.ok) { console.log("云服务已启动。请核对原账号和附件后再切换 DNS。"); process.exit(0) }
        if (response?.status === 503) break
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
      console.error("健康检查未通过，请确认迁机停写状态、恢复进度和数据库连接。")
      process.exit(1)'
    exit
  fi
  running=$(compose ps --status running -q cloud)
  if [ -n "$running" ]; then
    compose exec -T cloud node -e 'require("node:fs").accessSync("src/cloud/server/maintenance.ts")' 2>/dev/null ||
      fail '正在运行的云服务尚无停写保护。请先核对原配置并执行 start 升级云服务，或手动停掉旧版云服务。'
  fi
  compose up -d --no-deps --build maintenance
fi

attempts=0
until show_link 2>/dev/null; do
  attempts=$((attempts + 1))
  [ "$attempts" -lt 30 ] || fail '维护页尚未就绪，请检查维护服务日志，稍后使用 link。'
  sleep 1
done
