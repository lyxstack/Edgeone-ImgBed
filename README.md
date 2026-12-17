# edgeone-imgbed — CloudFlare ImgBed 的 EdgeOne 部署版

将 [MarSeventh/CloudFlare-ImgBed](https://github.com/MarSeventh/CloudFlare-ImgBed)（v2.7.9）适配到 **腾讯云 EdgeOne Makers（Pages）** 的版本，可直接通过 Git 仓库导入部署，并附带从原 Cloudflare KV 版迁移数据到 EdgeOne KV 的脚本。

- 运行架构：**EdgeOne Edge Functions**（单一 catch-all 函数承载全部后端路由）+ **EdgeOne KV**（变量名固定为 `img_url`，存放文件元数据与系统设置）+ **S3 兼容对象存储 / Telegram / Discord / HuggingFace / WebDAV** 等上传渠道。
- 本仓库的适配层来自 [imicq/edgeone-imgbed](https://github.com/imicq/edgeone-imgbed)，并在此基础上做了以下补强：
  - 同步上游 v2.7.9 之后的修复（代理安全限制、删除/Discord 分块清理、WebDAV、文件有效期、D1 长前缀等，基线更新到上游 `c8fc6f15`）。
  - 前端产物更新到上游最新 v2.7.9 构建并重新打入 EdgeOne 分片补丁。
  - 重写数据迁移脚本 `scripts/migrate-cf-kv.mjs`：支持从旧 CF 站直接拉取或读取后台备份 JSON，完整迁移「文件记录 + 分块 value + 系统设置 + 索引收尾」，并带校验、幂等与安全保护。

> 本项目遵循上游 MIT License，版权与许可声明见 [LICENSE](./LICENSE)。

---

## 一、部署到 EdgeOne（Git 导入）

仓库地址：`https://github.com/lyxstack/yongshizhen-imgbed`（公开）
EdgeOne 项目名称：`edgeone-imgbed`（仓库名仍为 `yongshizhen-imgbed`，不影响构建与部署）

### 1. 导入项目

1. 登录 [EdgeOne Makers 控制台](https://console.cloud.tencent.com/edgeone/makers)（国际站为 [EdgeOne Makers](https://pages.edgeone.ai)）。
2. 选择「从 Git 仓库导入 / 创建项目」，授权并选择仓库 `lyxstack/yongshizhen-imgbed`，分支 `main`。
3. 构建配置（仓库已有 `edgeone.json`，通常会自动识别；若需手填）：
   - 根目录：`/`
   - 构建命令：`npm run build`
   - 输出目录：`frontend-dist`
   - 安装命令：`npm install --workspaces=false --omit=dev --no-audit --no-fund`（项目无运行时依赖，很快）
4. 点击部署，等待首次构建完成（约 1–3 分钟）。

> 也可以直接访问控制台“新建项目”并带上仓库地址：`https://console.cloud.tencent.com/edgeone/makers/new?repository-url=https://github.com/lyxstack/yongshizhen-imgbed`。如果入口改版，按上面的手动导入步骤操作即可。

### 2. 创建并绑定 KV（必须）

1. 控制台进入「存储 / KV 存储」，开通后新建一个命名空间，例如 `yongshizhen-imgbed-kv`。
2. 回到项目 → KV 绑定 / 环境变量绑定，把该命名空间绑定到项目，**变量名必须填写 `img_url`**（代码里固定读取这个名字，写错会表现为“上传成功但列表为空 / 设置保存不上”）。
3. 保存后**重新部署一次**使绑定生效。

> EdgeOne KV 限制（官方）：一个账户 1 个 KV、容量 1 GB、最多 10 个命名空间；key 仅允许字母/数字/下划线（最长 512B）、Value ≤ 25 MB。本项目已通过 `deploy/edgeone/kv.js` 对业务 key 做可逆编码、metadata 与 TTL 独立存储，业务代码无需改动。

### 3. 环境变量（可选，推荐设置）

在项目「设置 → 环境变量」中配置，修改后需重新部署：

| 变量 | 是否必需 | 说明 |
| --- | --- | --- |
| `BASIC_USER` / `BASIC_PASS` | 否 | 后台默认管理员账号/密码。KV 里尚未保存安全设置时作为默认值；迁移 CF 数据后会被 KV 中的原 CF 管理员配置覆盖。 |
| `S3_SINGLE_PUT_MERGE` | 推荐 `true` | 分片合并时改为单次 PutObject，避免 EdgeOne 边缘函数执行时间限制导致合并超时。 |
| `EXPIRY_CLEANUP_TOKEN` | 否 | 手动触发过期文件清理时的校验令牌（`/api/manage/expiry` 等场景）。 |
| `GITHUB_TOKEN` | 否 | 提高后台「上游版本检测」调用 GitHub API 的额度。 |

### 4. 访问与验证

1. 部署完成后访问项目分配的域名（平台预置域名可能带访问校验/时效限制，长期对外使用建议在「域名管理」绑定自定义域名；中国大陆加速需按平台要求完成 ICP 备案）。
2. 首次打开后台：如果还没配置管理员，登录接口会直接放行创建会话（任意账号密码或留空按页面提示操作即可）；也可以在环境变量设置 `BASIC_USER` / `BASIC_PASS`。
3. 建议先完成下面的数据迁移，再在后台确认渠道配置并上传测试图片。

### 5. 上传渠道说明

- 支持：**S3 兼容对象存储**（内置纯 Web Crypto SigV4 客户端，适配 Cloudflare R2 的 S3 端点、腾讯云 COS、七牛、MinIO 等）、Telegram、Discord、HuggingFace、WebDAV 等（与上游一致的 KV 配置项）。
- **不支持 Cloudflare R2 绑定**（`env.img_r2` 会被适配层移除）、D1 绑定、Cloudflare Cache API 与 Cron Trigger。
  - 如果原 CF 部署用的是 R2 绑定渠道：请在 S3 渠道中改填 R2 的 S3 Endpoint（`https://<accountid>.r2.cloudflarestorage.com`）、Region、Bucket、AccessKeyId、SecretAccessKey，并按需开启 Path-Style / 填写 CDN 域名。
  - 如果原部署用的是 Telegram / Discord / S3 / WebDAV 等凭据配置在 KV 设置里的渠道：迁移设置后即可继续使用。
- Edge Functions 限制：代码包 ≤ 5MB、请求体约 5MB（实测 4.9MB 正常、5.8MB 返回 545）。前端已打补丁：直传阈值 **4.5MB**，非 S3 渠道分片大小 **4.5MB**（S3 因分片暂存 KV 保持 900KB），分片并发 **6**（`scripts/patch-frontend-edgeone.mjs`，构建时自动执行）。
- 性能说明：
  - 首页构建时补齐了首屏优化：背景/Logo 替换为 WebP（背景 1.8MB→约 170KB、Logo 182KB→28KB）；`index.html` 首个内联 bootstrap 后注入预加载脚本，与 `/api/userConfig`、`/api/auth/sessionCheck`（以及登录态下的 `/api/channels`）并行预取关键 JS/CSS 和首屏图片；补丁产物统一追加 `?v=<sha1前8位>` 版本参数，配合静态资源长缓存可安全更新。
  - Telegram 渠道：EdgeOne 边缘函数直连 `api.telegram.org` 会超时（各端口/IP 实测均不可达），需保留 Cloudflare Worker（或同类境外反代）`tg.yongshizhen.com` 中转；中转会带来约 0.6–1s 的握手开销，单请求延迟主要来自该段网络。响应头 `x-relay-*` 与 `?timing=1` 的 `Server-Timing`（`tg-worker`/`tg-send`）可用于定位。若想彻底去掉中转，需改用 S3/R2 等 EO 可直连的存储渠道。
- 已知限制（与上游移植版一致）：去重扫描（dedup）在 EdgeOne 下不做实际对象读取；CF 缓存清理在 EdgeOne 下为空实现；没有 Cron，过期清理依赖访问后台列表触发或手动调用清理接口。

---

## 二、从 Cloudflare KV 迁移数据到 EdgeOne KV

迁移脚本：`scripts/migrate-cf-kv.mjs`（Node.js 18+，无需安装依赖）。

### 会迁移什么

- **文件记录**：旧 CF KV 中每条文件记录（key = 文件 ID，metadata 为文件信息；对于 TelegramNew/Discord 分块文件还会带上 `value` 内容）。
- **系统设置**：`manage@` 前缀下的全部设置项（含管理员账号密码、上传渠道凭据、安全/页面/上传设置等）。
- **索引**：文件写完后自动收尾重建索引，后台列表可直接看到全部记录。
- **不会迁移**：图片/文件本体（它们存放在 Telegram / Discord / S3 等上传渠道中，不在 KV 里），也不迁移 CF 专属绑定/缓存/Cron。

### 方式 A：直接从旧 CF 站点拉取（推荐，免手工导出）

前提：旧 CF 图床仍可访问，且你知道原后台管理员账号密码（如果旧站未配置管理员，可省略账号密码）。

```bash
cd yongshizhen-imgbed
node scripts/migrate-cf-kv.mjs \
  --source-url https://你的CF图床域名 \
  --source-username 原后台账号 --source-password '原后台密码' \
  --target-url https://你的EO图床域名 \
  --save-dump ./cf-kv-backup.json
```

- 新 EO 站点刚部署、KV 为空时无需 `--target-username/--target-password`（默认用 `admin/admin` 触发未配置管理员时的登录）；如果 EO 项目设置了 `BASIC_USER` / `BASIC_PASS`，请加上 `--target-username` / `--target-password`。
- `--save-dump` 会在导入前把从旧站拉到的完整数据存一份到本地，强烈建议保留。

### 方式 B：使用旧后台导出的备份 JSON

1. 登录旧 CF 图床后台 → 系统状态 → 数据备份（备份所有文件元数据和系统设置），下载 `imgbed_backup_YYYY-MM-DD.json`。
2. 执行：

```bash
node scripts/migrate-cf-kv.mjs --dump ./imgbed_backup_YYYY-MM-DD.json \
  --target-url https://你的EO图床域名
```

### 常用参数

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--chunk <n>` | `50` | 每批上传的文件条数（与上游官方恢复逻辑一致） |
| `--max-bytes <n>` | `700000` | 单次请求体字节上限，低于 Edge Functions 的 1MB 限制；分块 value 较大时会自动缩小批次 |
| `--save-dump <path>` | - | 从源站拉取后保存标准备份 JSON |
| `--skip-settings` | 关 | 只迁移文件记录，不覆盖目标站设置（仍会触发索引收尾） |
| `--force` | 关 | 目标站已有数据时仍强制导入（覆盖同 ID 记录，并按备份清理旧索引中的多余记录） |
| `--dry-run` | 关 | 只拉取/统计，不向目标站写入 |

### 迁移后检查清单

1. 脚本输出 `迁移完成`，且「后台列表接口返回：共 N 条记录」与旧站一致。
2. 用**原 CF 后台的管理员账号密码**登录 EO 站点（导入设置后管理员账号密码已替换为旧站配置）。
3. 打开后台文件列表，确认数量、目录、标签等正常。
4. 打开一条旧图片的直链（EO 域名下的 `/file/...` 或你配置的渠道/CDN 直链），确认能正常返回。
5. 上传一张新图片，确认「上传 → 列表 → 访问 → 删除」整条链路正常。
6. 如旧站自定义域名还要继续使用，把域名解析改到 EdgeOne 并绑定即可；图片直链若写死了旧域名，可在后台或站点配置里替换域名。

### 常见问题

- **目标站已有数据被拒绝**：脚本默认防止误覆盖。确认要覆盖时追加 `--force`。
- **旧站登录 401**：账号或密码不对；若旧站开启了额外的 Cloudflare Access 等保护，脚本无法直接访问，请改用方式 B 导出备份 JSON。
- **旧版本 CF 后台没有批量接口**：方式 A 依赖 `/api/manage/batch/*` 接口（ImgBed 2.x 均带）。版本过旧时请先在旧后台导出备份，或先升级旧站再迁移，改用方式 B。
- **请求体过大 / 413**：调小 `--chunk` 或 `--max-bytes`。
- **迁移后旧图 404**：先确认旧图所在渠道的凭据仍有效（Telegram Bot Token / Chat ID、S3 配置等）；如果旧站用的是 R2 绑定，请改为配置 S3 渠道；再确认文件记录中的 `Channel` / 渠道名与设置项匹配。
- **列表数量对不上**：确认旧站没有在迁移后又新增文件；重新运行迁移（加 `--force`）会按最新备份整库对齐。

---

## 三、本地开发与验证

```bash
# 仅生成/更新前端补丁（构建时自动执行，幂等）
npm run build

# 运行上游移植版自带的本地冒烟测试（内存 KV + 模拟 EdgeOne 上下文）
# 注意：项目源码沿用上游省略 .js 扩展名的写法和 onRequest 以外的命名，Node 直接运行 ESM 需要解析扩展名或使用打包器；
# 部署到 EdgeOne 时由平台打包器处理，无需本地额外配置。
```

目录说明：

```
edge-functions/[[default]].js   唯一 EdgeOne 函数入口（catch-all），转发到 deploy/edgeone/index.js
deploy/edgeone/                 EdgeOne 适配层：index.js 路由表、env.js 运行时兼容、kv.js KV 兼容、s3.js 轻量 S3 客户端、cache.js 缓存旁路
core/                           业务逻辑（由上游 functions/ 改名，处理函数命名由 onRequest* 改为 handle*）
frontend-dist/                  前端构建产物（已打入 4.5MB 分片补丁、首屏预加载/WebP 资源与上游更新提示脚本）
scripts/patch-frontend-edgeone.mjs  前端补丁 + 生成 SPA 回退页（部署构建时运行）
scripts/migrate-cf-kv.mjs       CF KV → EdgeOne KV 迁移脚本
scripts/upstream-sync.mjs       上游更新检测/抓取辅助脚本（维护用）
edgeone.json                    EdgeOne 项目构建配置
```

### 二次开发注意（改代码前必读）

1. 函数目录必须是 `edge-functions/`（或 `cloud-functions`），`functions/` 不会被 EdgeOne 识别。
2. **只保留一个 catch-all 函数文件** `edge-functions/[[default]].js`，避免核心代码被打包多份超过 5MB 限制。
3. 业务处理函数统一命名为 `handle` / `handleGet` / `handlePost` / `handleOptions` 等，**不要**改回 `onRequestGet` / `onRequestPost`：EdgeOne 运行时会扫描这些命名导出并直接调用，绕过入口路由表。
4. EdgeOne KV 的 key 只允许 `[A-Za-z0-9_]`，所有业务 key 必须走 `core` 里的 `db`（最终到 `deploy/edgeone/kv.js` 编码），不要直接拿业务 key 去调用原生 KV。
5. 不要引入 `@aws-sdk/client-s3`、`@sentry/*` 等大依赖；S3 统一用 `deploy/edgeone/s3.js`。
6. 大文件靠前端分片（非 S3 渠道 4.5MB/片；S3 渠道 900KB/片）进入函数，合并时配合 `S3_SINGLE_PUT_MERGE=true`。
7. 上游同步：`core/utils/upstreamBaseline.js` 记录了当前适配的上游基线（v2.7.9 / `c8fc6f15816cc3634bc5bdc17947a141c3c1e5f3`）；可用 `node scripts/upstream-sync.mjs check` 查看上游是否有新版本。

---

## 四、致谢

- [MarSeventh/CloudFlare-ImgBed](https://github.com/MarSeventh/CloudFlare-ImgBed) — 原项目（MIT）
- [imicq/edgeone-imgbed](https://github.com/imicq/edgeone-imgbed) — EdgeOne 适配层基础（MIT）
- [cf-pages/Telegraph-Image](https://github.com/cf-pages/Telegraph-Image) — 上游项目的起点
