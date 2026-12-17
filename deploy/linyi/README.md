# linyi.work/ZhenXun

帧寻的网页版，跑在腾讯云轻量服务器（新加坡）上。服务器地址不写死在代码里：仓库变量 `DEPLOY_HOST`（Settings → Variables，例如 `ubuntu@your-server`）给出，本文用 `$DEPLOY_HOST` 指代。

- **网关**：服务器上 `zhenyan-evidence-gateway`（Caddy）占着 80/443，也服务 mantramcp.cloud 和 aixit.club。`linyi.work` 一个项目一个路径，帧寻是 `/ZhenXun/`，以后的项目照 `linyi.work.caddy` 再加一段 `handle_path /新项目/*`。第一次加路由用 `add-route.sh`（备份、追加、校验、重载，失败自动恢复）。
- **容器**：`zhenxun`，代码在 `~/projects/zhenxun`，数据在 Docker 卷 `zhenxun_zhenxun-data`。`PUBLIC_DEMO=1`：访客隔离、不开放平台账号、只能导入 B 站和上传。
- **COS**：存储桶用 cosfs 挂在服务器 `/lhcos-data`。上传的视频处理完后移到 `/lhcos-data/zhenxun/<任务>/`，任务目录里留软链接，回看照常；会话数据库和关键帧留在系统盘（cosfs 读写小文件慢，也不适合 SQLite）。
- **账号与用量**。导入视频、提问和学习 AI 需要登录，可以使用游客体验。此站在 `compose.yaml` 指定 `PLAN_LIMITS=unlimited`，优先于旧 `.env` 中的设置，所有新老账号都只统计每日提问、链接解析和上传用量，不限制次数。站点同时使用 `DAILY_BUDGET_YUAN=0`，仍统计模型和转写开销，取消全站每日费用上限。登录、游客注册频控、并发和上传安全限制保持有效。其他自建站可独立配置这两个参数。
- **第三方登录**。GitHub / Google 登录在 `.env` 里填 `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`（或 GOOGLE_…）后出现，回调地址是 `https://linyi.work/ZhenXun/api/auth/github/callback`（google 同理）。
- **密钥**：`~/projects/zhenxun/deploy/linyi/.env`（只在服务器上，不进仓库），例如 `DEEPSEEK_API_KEY=…`。改完运行 `cd ~/projects/zhenxun && sudo docker compose -f deploy/linyi/compose.yaml up -d`。

## 路径与登录

帧寻的会话 Cookie 只在 `/ZhenXun` 下生效。网关必须先把 `/zhenxun/` 等大小写变体和无尾斜杠的入口转到 `/ZhenXun/`，再交给应用。仅在代理内部改写会导致刷新时重置身份。用 `bash deploy/linyi/gateway-smoke.sh` 可在本机通过 Docker 验证跳转、查询参数与其他路径。

应用自动部署不会更新已存在的共享网关。变更路由时先备份并核对当前 Caddyfile，只替换本站对应规则，保持绑定挂载的文件不变。校验整份配置后平滑重载，再检查小写入口、登录和其他站点。失败时原位恢复备份并重载。

## 自动部署

main 每次更新、后端和前端测试都通过后，CI 的 Deploy 任务把 `git archive --add-virtual-file=REVISION:<提交> HEAD backend front deploy` 通过 SSH 发给服务器。服务器地址取仓库变量 `DEPLOY_HOST`；本机的一次性设置脚本同样从环境变量 `DEPLOY_HOST` 读取（`DEPLOY_HOST=ubuntu@… bash deploy/linyi/setup-auto-deploy.sh`）。那把密钥在服务器上被限定只能运行 `receive.sh`：

1. 在旧容器继续服务的同时构建 `zhenxun:<提交>`；构建失败什么都不切换。
2. 等进行中的导入和回答结束（容器内 `GET /api/internal/busy`），最多 10 分钟（`ZHENXUN_DRAIN_WAIT`），超时照常切换并在输出里说明。
3. `zhenxun:current` 指向新镜像，`zhenxun:previous` 指向旧镜像，重启。
4. 检查：容器的深度健康检查（数据目录可写、数据库能写入、COS 挂载在线、ffmpeg 能运行；`/api/health?deep=1`，只在容器内可用），再经网关访问 `https://linyi.work/ZhenXun`，版本号必须等于这次的提交，页面资源路径必须正确。CI 结束前也会从外网再核对一次版本号。
5. 任何一步失败：`previous` 重新标为 `current` 并启动，不重新构建、不联网，几秒完成。

密钥能运行的是服务器上的一份固定副本 `~/.local/bin/zhenxun-receive`，不是随代码送来的 `receive.sh`（否则这把密钥就能在宿主机上以 sudo 运行任意脚本）。改了 `receive.sh` 之后，由有服务器权限的人更新副本：

```bash
scp deploy/linyi/receive.sh "$DEPLOY_HOST":/tmp/zhenxun-receive \
  && ssh "$DEPLOY_HOST" 'install -m 755 /tmp/zhenxun-receive ~/.local/bin/zhenxun-receive && rm /tmp/zhenxun-receive'
```

每次部署记在服务器 `~/.zhenxun-deploys.log`（最近 50 次）。按提交号打标签的镜像保留最近 5 个（`ZHENXUN_KEEP_IMAGES`），手工打的标签不动。线上是哪个提交：`curl -s https://linyi.work/ZhenXun/api/health` 的 `version`。

手动回到上一版：

```bash
cd ~/projects/zhenxun && sudo docker tag zhenxun:previous zhenxun:current \
  && sudo docker compose -f deploy/linyi/compose.yaml up -d --no-build
```

换到任意一个保留的版本：`sudo docker images zhenxun` 找到提交号，`sudo env ZHENXUN_TAG=<提交> docker compose -f deploy/linyi/compose.yaml up -d --no-build`。

部署参数（公开演示、ASR/OCR、线程等）在 `deploy/linyi/app.env`，随代码提交；密钥只在服务器 `deploy/linyi/.env`。

一次性设置（在本机仓库根目录运行）：

```bash
bash deploy/linyi/setup-auto-deploy.sh
```

没设置之前，Deploy 任务会显示跳过，不影响 CI。

本机桌面版不受影响：本地用本地模型（mlx-whisper、Vision、Ollama），网页版用云端接口与服务器上的模型，靠环境变量区分。
