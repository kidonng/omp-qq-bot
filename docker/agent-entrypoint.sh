#!/usr/bin/env bash
set -euo pipefail

mkdir -p \
  "$HOME/.local/share/mise/shims" \
  "$HOME/.config/mise" \
  "$HOME/.cache/mise" \
  "$HOME/.omp"

OMP_VERSION="${OMP_VERSION:-latest}"
OMP_AUTO_UPDATE_ON_START="${OMP_AUTO_UPDATE_ON_START:-false}"

if ! mise which omp >/dev/null 2>&1; then
  echo "[agent] omp not found in mise; installing oh-my-pi@${OMP_VERSION}..." >&2
  mise use -g "oh-my-pi@${OMP_VERSION}"
elif [ "$OMP_AUTO_UPDATE_ON_START" = "true" ]; then
  echo "[agent] Updating oh-my-pi via mise..." >&2
  mise upgrade oh-my-pi || echo "[agent] Warning: mise upgrade failed; continuing with installed version" >&2
fi

# Generate runtime environment context appended to omp's system prompt.
ENV_PROMPT_FILE="${OMP_APPEND_SYSTEM_PROMPT_FILE:-/tmp/omp-agent-env-prompt.md}"
OS_NAME="Fedora Linux"
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  if [ -n "${PRETTY_NAME:-}" ]; then
    OS_NAME="$PRETTY_NAME"
  fi
fi
ARCH="$(uname -m)"
GIT_VER="$(git --version 2>/dev/null || echo 'git')"
MISE_VER="$(mise --version 2>/dev/null || echo '')"
MISE_LABEL="${MISE_VER:+mise $MISE_VER}"
MISE_LABEL="${MISE_LABEL:-mise}"

cat > "$ENV_PROMPT_FILE" <<EOF
## Runtime Environment (omp-qq-bot Sandboxed Agent)

- **Channel**: You are connected to users through QQ via \`omp-qq-bot\`. Replies are rendered in QQ chat (keep formatting concise; sent messages cannot be edited).
- **OS & Isolation**: Running inside a non-root \`${OS_NAME}\` (${ARCH}) container with a read-only root filesystem. You do NOT have \`root\`, \`sudo\`, or \`dnf\` privileges, and you cannot access the host machine.
- **Preinstalled Tools**: \`${GIT_VER}\`, \`${MISE_LABEL}\`, and core POSIX utilities.
- **Installing Additional Tools**: When you need runtimes or CLI tools (e.g. \`node\`, \`bun\`, \`python\`, \`uv\`, \`go\`, \`ripgrep\`, \`jq\`, \`ffmpeg\`), install or run them in user space via **\`mise\`**:
  - Persistent user-space install: \`mise use -g <tool>\` (shims are already on \`PATH\`, immediately available to subsequent commands).
  - One-off execution: \`mise exec <tool> -- <command>\`.
  - Do NOT attempt \`sudo dnf\`, and do NOT uninstall or overwrite \`oh-my-pi\` itself.
- **Filesystem Boundaries**:
  - Current session workspace (under \`/srv/workspaces\`) is persistent and writable.
  - User-uploaded inbound attachments (under \`/srv/inbox\`) are **read-only**.
  - Temporary scratch files can be placed in \`/tmp\`.
- **Sending Files to QQ**: To send a generated image, document, audio, or video file back to the QQ chat, call the \`qq_send_media\` tool with the file's path inside the workspace or \`/srv/inbox\`.
EOF

export OMP_APPEND_SYSTEM_PROMPT_FILE="$ENV_PROMPT_FILE"
export OMP_SPAWNER_SOCKET="${OMP_SPAWNER_SOCKET:-/run/omp-bridge/spawner.sock}"
export OMP_SPAWNER_ALLOWED_ROOT="${OMP_SPAWNER_ALLOWED_ROOT:-/srv/workspaces}"

exec /usr/local/libexec/omp-spawner
