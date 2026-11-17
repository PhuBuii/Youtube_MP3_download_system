#!/usr/bin/env bash
# Chạy toàn bộ PB Media Fetch ở local: Backend (FastAPI) + Cloudflare Worker (wrangler dev) + Frontend (Vite).
#
#   ./run.sh              # cài dependency nếu thiếu rồi chạy cả 3
#   ./run.sh --install    # ép cài lại dependency trước khi chạy
#
# Ctrl+C để dừng tất cả. Log từng service nằm trong thư mục .logs/
# Chạy được trên Linux/macOS và Git Bash (Windows).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG_DIR="$ROOT/.logs"
BACKEND_PORT="${BACKEND_PORT:-8000}"
WORKER_PORT="${WORKER_PORT:-8787}"
FRONTEND_PORT="${FRONTEND_PORT:-5173}"
FORCE_INSTALL=0
[[ "${1:-}" == "--install" ]] && FORCE_INSTALL=1

c_info=$'\e[36m'; c_ok=$'\e[32m'; c_err=$'\e[31m'; c_off=$'\e[0m'
log()  { echo "${c_info}[run]${c_off} $*"; }
ok()   { echo "${c_ok}[ok]${c_off}  $*"; }
die()  { echo "${c_err}[err]${c_off} $*" >&2; exit 1; }

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) IS_WINDOWS=1; VENV_BIN="Scripts" ;;
  *)                    IS_WINDOWS=0; VENV_BIN="bin" ;;
esac

# ---------- kiểm tra công cụ ----------
command -v node >/dev/null || die "Thiếu Node.js (https://nodejs.org)."
command -v npm  >/dev/null || die "Thiếu npm."
PYTHON=""
for candidate in python3 python py; do
  if command -v "$candidate" >/dev/null && "$candidate" -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null; then
    PYTHON="$candidate"; break
  fi
done

# ---------- cài đặt ----------
VENV_PY="$ROOT/backend/.venv/$VENV_BIN/python"
[[ -x "$VENV_PY" || -x "$VENV_PY.exe" ]] || FORCE_VENV=1
if [[ "${FORCE_VENV:-0}" == 1 ]]; then
  [[ -n "$PYTHON" ]] || die "Thiếu Python >= 3.10 để tạo backend/.venv."
  log "Tạo virtualenv backend/.venv"
  "$PYTHON" -m venv "$ROOT/backend/.venv"
  FORCE_INSTALL=1
fi
if [[ "$FORCE_INSTALL" == 1 ]] || ! "$VENV_PY" -c 'import fastapi, yt_dlp' 2>/dev/null; then
  log "Cài Python dependencies"
  "$VENV_PY" -m pip install -q --upgrade pip
  "$VENV_PY" -m pip install -q -r "$ROOT/backend/requirements.txt"
fi

# frontend là npm workspace -> node_modules nằm ở root
if [[ "$FORCE_INSTALL" == 1 || ! -d "$ROOT/node_modules/vite" ]]; then
  log "Cài npm dependencies (frontend)"
  (cd "$ROOT" && npm install)
fi
if [[ "$FORCE_INSTALL" == 1 || ! -d "$ROOT/cloudflare-worker/node_modules/wrangler" ]]; then
  log "Cài npm dependencies (cloudflare-worker)"
  (cd "$ROOT/cloudflare-worker" && npm install)
fi

for dir in backend frontend; do
  if [[ ! -f "$ROOT/$dir/.env" && -f "$ROOT/$dir/.env.example" ]]; then
    cp "$ROOT/$dir/.env.example" "$ROOT/$dir/.env"
    log "Tạo $dir/.env từ .env.example"
  fi
done

# ---------- chạy service ----------
mkdir -p "$LOG_DIR"
PIDS=()

start() { # start <tên> <thư mục> <lệnh...>
  local name="$1" dir="$2"; shift 2
  (cd "$dir" && exec "$@") >"$LOG_DIR/$name.log" 2>&1 &
  PIDS+=("$!")
  log "Khởi động $name (pid $!) -> .logs/$name.log"
}

cleanup() {
  trap - INT TERM EXIT
  echo
  log "Đang dừng các service..."
  for pid in "${PIDS[@]}"; do
    if [[ "$IS_WINDOWS" == 1 && -r "/proc/$pid/winpid" ]]; then
      # Git Bash: kill cả cây process (npm -> node -> workerd/esbuild)
      taskkill //PID "$(cat "/proc/$pid/winpid")" //T //F >/dev/null 2>&1 || true
    else
      pkill -TERM -P "$pid" 2>/dev/null || true
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
  ok "Đã dừng."
}
trap cleanup INT TERM EXIT

port_busy() {
  if command -v curl >/dev/null; then
    curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$1" && return 0
  fi
  return 1
}
for p in "$BACKEND_PORT" "$WORKER_PORT" "$FRONTEND_PORT"; do
  port_busy "$p" && die "Port $p đang bị chiếm. Hãy tắt tiến trình đang dùng port này rồi chạy lại."
done

# uvicorn --reload never restarts the worker when launched from Git Bash on Windows
# (it logs "Reloading..." and keeps serving the old code), so it is off there.
RELOAD_FLAG=()
[[ "$IS_WINDOWS" == 0 ]] && RELOAD_FLAG=(--reload)
start backend  "$ROOT/backend"           "$VENV_PY" -m uvicorn app.main:app "${RELOAD_FLAG[@]}" --host 127.0.0.1 --port "$BACKEND_PORT"
start worker   "$ROOT/cloudflare-worker" npx wrangler dev worker.js --local --port "$WORKER_PORT"
start frontend "$ROOT/frontend"          npx vite --host 127.0.0.1 --port "$FRONTEND_PORT" --strictPort

wait_for() { # wait_for <tên> <url> <timeout giây>
  local name="$1" url="$2" timeout="$3" i=0
  until curl -s -o /dev/null --max-time 2 "$url"; do
    sleep 1; i=$((i + 1))
    if (( i >= timeout )); then
      echo "${c_err}[err]${c_off} $name chưa sẵn sàng sau ${timeout}s. 20 dòng log cuối:"
      tail -n 20 "$LOG_DIR/$name.log" || true
      return 1
    fi
  done
  ok "$name sẵn sàng: $url"
}

wait_for backend  "http://127.0.0.1:$BACKEND_PORT/health" 60
wait_for worker   "http://127.0.0.1:$WORKER_PORT/"         90
wait_for frontend "http://127.0.0.1:$FRONTEND_PORT/"       60

echo
ok "Mở app: ${c_info}http://127.0.0.1:$FRONTEND_PORT${c_off}  (Ctrl+C để dừng)"
[[ "$IS_WINDOWS" == 1 ]] && log "Windows: backend không tự reload, sửa code backend xong hãy chạy lại ./run.sh"
echo

# Gộp log của cả 3 service ra terminal
tail -n 0 -F "$LOG_DIR/backend.log" "$LOG_DIR/worker.log" "$LOG_DIR/frontend.log" &
PIDS+=("$!")
wait
