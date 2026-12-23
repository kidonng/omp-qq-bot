# SnowLuma

本机通过 `dev/docker-compose.yml` 管理 SnowLuma 容器。

- 容器名：`snowluma`
- 镜像：`motricseven7/snowluma:latest`（2.4.0，`linux/arm64`）
- Compose 命令：`docker compose -f dev/docker-compose.yml <cmd>`
- 端口：
  - `6081` noVNC 远程桌面（首次登录/重登扫码）
  - `5099` SnowLuma WebUI
  - `3000` OneBot HTTP
  - `3001` OneBot WebSocket
- 数据卷（`external: true`，必须保留）：
  - `qq-gateway-data` → `/app/data`
  - `qq-client-config` → `/app/.config`
  - `qq-client-data` → `/app/.local/share`
- QQ：`UIN=28<redacted>`
- 配置与凭据路径（容器内，不要在仓库里重复保存密钥）：
  - OneBot 配置与 accessToken：`/app/data/config/onebot_28<redacted>.json`
  - WebUI 配置：`/app/data/config/webui.json`
  - 远程桌面密码文件：`/app/data/config/vnc-password`

## 注意

- 重建容器（升级镜像、改 Compose 配置）会改变 `/etc/machine-id` 与 hostname，QQ 可能视为新设备并要求在 noVNC 重新扫码；数据卷不会丢。
- 仅重启请用 `docker compose -f dev/docker-compose.yml restart`，不重建容器。
- 当前登录态可通过 OneBot 验证：`get_login_info` 应返回 `user_id=28<redacted>`。
