# linyi.work/ZhenXun

帧寻的网页版，跑在腾讯云轻量服务器（新加坡）上。服务器地址不写死在代码里：仓库变量 `DEPLOY_HOST`（Settings → Variables，例如 `ubuntu@your-server`）给出，本文用 `$DEPLOY_HOST` 指代。

- **网关**：服务器上 `zhenyan-evidence-gateway`（Caddy）占着 80/443，也服务 mantramcp.cloud 和 aixit.club。`linyi.work` 一个项目一个路径，帧寻是 `/ZhenXun/`，以后的项目照 `linyi.work.caddy` 再加一段 `handle_path /新项目/*`。第一次加路由用 `add-route.sh`（备份、追加、校验、重载，失败自动恢复）。
- **容器**：`zhenxun`，代码在 `~/projects/zhenxun`，数据在 Docker 卷 `zhenxun_zhenxun-data`。`PUBLIC_DEMO=1`：访客隔离、不开放平台账号、只能导入 B 站和上传。
- **COS**：存储桶用 cosfs 挂在服务器 `/lhcos-data`。上传的视频处理完后移到 `/lhcos-data/zhenxun/<任务>/`，任务目录里留软链接，回看照常；会话数据库和关键帧留在系统盘（cosfs 读写小文件慢，也不适合 SQLite）。
- **账号与用量**。导入视频、提问和学习 AI 需要登录，可以使用游客体验。此站在 `compose.yaml` 指定 `PLAN_LIMITS=unlimited`，优先于旧 `.env` 中的设置，所有新老账号都只统计每日提问、链接解析和上传用量，不限制次数。站点同时使用 `DAILY_BUDGET_YUAN=0`，仍统计模型和转写开销，取消全站每日费用上限。登录、游客注册频控、并发和上传安全限制保持有效。`GUESTS_PER_ADDRESS` 限制同一网络地址在滚动 24 小时内可注册的游客数量，默认 3，本站在 `app.env` 设为 30。其他自建站可独立配置上述参数。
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

## 静态文件和可选 CDN

镜像在两套 Vite 构建结束后执行 `node scripts/precompress.mjs`。保留原文件，只额外写入更小的 Brotli 和 gzip 版本。普通本地构建和桌面打包不运行这一步。HTML 禁止存储，带哈希的文件可缓存一年，其他固定资源缓存一小时，允许后台更新一天。接口和流式回答沿用各自的响应策略。

`WEB_ASSET_HISTORY` 默认关闭，本站在 `app.env` 设为 `1`，还要求 `PUBLIC_DEMO=1`。每次启动在后台把两个 assets 目录里的哈希文件和压缩副本保存到 `$GONGJING_DATA_DIR/web-assets/`。当前镜像优先，旧文件按最后一次出现在构建中的时间保留 14 天，合计最多 512 MiB，超过时优先清理旧版本。写入失败会记日志，当前镜像照常服务。首次启用前如需保护已经打开的旧页面，须先从上一镜像的 `/app/front/dist` 将这两组哈希文件按原目录结构复制到数据卷的 `web-assets/`，复制时使用当前时间。此机制不消除容器替换时的短暂连接中断。

`ASSET_ORIGIN` 默认留空，所有文件由本站提供。使用独立静态域名时按以下顺序操作。

1. 从待发布镜像的 `/app/front/dist` 取产物。以 `ASSET_ORIGIN=https://cdn.example.com/zhenxun` 为例，将 `assets/`、`study/assets/` 下匹配 `^.+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$` 的原文件分别增量上传到对象存储的 `zhenxun/assets/` 和 `zhenxun/study/assets/`。使用存储厂商 CLI，只从环境变量读取凭据。不要同步删除旧文件，旧版本至少保留 14 天。HTML、接口、OCR 固定模型及运行库留在本站。
2. 按原后缀设置 MIME，尤其 JS 用 `text/javascript`、CSS 用 `text/css`、WASM 用 `application/wasm`。设置 `Cache-Control: public, max-age=31536000, immutable`。为本站允许匿名跨域 GET 和 HEAD，公开文件可用 `Access-Control-Allow-Origin: *`，不转发 Cookie，不缓存 404。建议由 CDN 按 `Accept-Encoding` 协商压缩并返回 `Vary: Accept-Encoding`。不要把 .br 或 .gz 直接覆盖原对象。
3. 验证两个路径的脚本、字体和 Worker 均返回 200 且有 CORS 头，再在容器环境设置 `ASSET_ORIGIN` 并重建容器。清空此变量即可回到本站。无需改网关。入口脚本、预加载和样式加载出错会各自重试本站地址。已运行页面的后续动态模块沿用入口所在源，CDN 在运行中断开时仍可能需要重新打开页面。

浏览器限制跨源 Worker 构造。两套应用都用相对 URL，跨源时由同源 Blob 模块静态导入 CDN Worker，后续依赖相对于该模块加载。若使用 CSP，需允许相应 CDN 脚本、样式和字体、`worker-src 'self' blob:` 以及入口页的内联脚本。上线前同时检查 CDN 可用和不可用时的首页、题库及计算功能。
