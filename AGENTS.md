# AGENTS.md — mfilmory

本仓库是 Afilmory 的**静态 Web 前端 fork**。原项目的 `AGENTS.md` 里关于后端（`be/`）、SSR（`apps/ssr`）、iOS（`apps/mobile`）、官网/文档站的规则全部作废，那些目录已删除。以下规则只适用于本仓库现存内容。

## 权威文档

- `DESIGN.md` — `apps/web` + `packages/ui` 的**规范性设计系统**：UIKit 颜色 token、material/blur 角色、圆角、字体、弹簧动效、z-index 分层、布局、图标，以及 §13 里明确「不要照抄」的违规文件清单。改 UI 前必读。
- `apps/web/AGENTS.md` — 指向 `DESIGN.md` 的简短红线清单。
- `README.md` — 安装、配置（`config.json` / `builder.config.ts` / `.env`）、构建与部署。
- `rss-spec.md` — SPA 的 RSS 输出规范。

## 命令

```bash
pnpm install              # preinstall 会 seed config.json / builder.config.ts
pnpm dev                  # SPA 开发服务器 :1924（先跑 build:manifest precheck）
pnpm build                # 生产构建 → apps/web/dist（纯静态）
node --import tsx scripts/cloudflare-build.ts  # Workers 构建，复用独立 R2 缓存
pnpm build:manifest       # 照片流水线：存储同步 → EXIF/缩略图/blurhash → photos-manifest.json
pnpm build:manifest -- --force   # 全量重建照片与 manifest
pnpm build:demo           # 无 S3 的 demo 数据 + 构建
pnpm preview              # 预览 dist/
pnpm type-check           # pnpm -r type-check
pnpm lint                 # eslint --fix
```

注意：`apps/web/src/generated-routes.ts` 由 `vite-plugin-route-builder` 在首次构建时生成（已 gitignore）。全新 clone 后先 `pnpm build` 再 `pnpm type-check`，否则 `type-check` 会因为找不到生成文件而报错——上游 CI 也是这个顺序。

## 架构（现存部分）

```
packages/builder (CLI 流水线)
   sync (S3 / local / GitHub) → EXIF/thumb/blurhash → apps/web/src/data/photos-manifest.json
                                        │
apps/web (Vite + React 19 SSG SPA) ←────┘
   manifestInjectPlugin 把 JSON 外置成 photos-manifest.<hash>.json（dev 时内联），
   并把首屏缩略图 preload 写进 HTML；ssgPrerenderPlugin 在 closeBundle 用 entry-server.tsx
   （从 generated-routes.ts 派生）将 /、/map（noindex 骨架屏）与全部 /photos/<id>.html 静态预渲染
   （含每张照片独立 OG meta，/manifest 故意留作纯客户端 SPA 回退，新增未覆盖路由会在构建期失败），
   浏览器首屏直出后由 hydrateRoot 无缝水合，PhotoLoader 读 window.__MANIFEST_URL__
```

- **没有后端**。`apps/web` 必须能脱离任何 API 独立运行：不要假设有登录、点赞、评论、后台。需要后端的能力走 feature-detect 或直接不渲染。
- `apps/web` 是唯一的 Web UI 代码库；页面（`src/pages`）只做路由壳，真实 UI/逻辑在 `src/modules/<domain>/`。
- 配置分层不要混：`builder.config.ts` 是**基础设施**（照片来源、并发、插件）；`site.config.ts` + `config.json` 是**展示**（站名、作者、主题色、地图、备案）。二者都只在构建期被读取。
- 照片流水线只允许 `packages/builder` 碰存储；共享类型在 `packages/typing`；照片查询一律走 `packages/data` 的 `PhotoLoader`。
- 存储重试/超时在 `storage.maxAttempts` / `retryBaseDelayMs` / `retryMaxDelayMs` / `uploadTimeoutMs`（S3/B2/GitHub 通用，只重试瞬时错误）。上传最终失败会写 `lastProcessSuccess: false` + `uploadFailures`，下一次增量构建自动重试。资源池并发配置在 `system.processing`（`cpuConcurrency` / `sharpConcurrency` / `cpuWorkerCount` / `networkConcurrency`，`storage.downloadConcurrency` / `storage.uploadConcurrency` 优先于 `networkConcurrency`，构建期由 `NetworkPool` 单层限流）。
- `pnpm dev` 的 `precheck` 会真的去跑 `build:manifest`（因此需要 `.env` / `builder.config.ts` 可用）；只想跑 Vite 时用 `pnpm --filter @afilmory/web exec vite`。

## 插件（全部在仓库内，没有外部插件目录）

- `apps/web/plugins/vite/*` — SPA 的 Vite 插件：`manifest-inject`（外置 manifest + 首屏图片 preload/preconnect）、`inline-main-css`、`ssg-prerender`（从 `generated-routes.ts` 派生预渲染 `/`、`/map` 及全部 `/photos/<id>.html`，校验路由全覆盖）、`site-config-inject`、`photos-static`、`og-image-plugin`（构建期 OG + favicon）、`feed-sitemap`、`locales-json`（点号 key 展开）、`i18n-hmr`、`deps`（分包）、`ast`（`tw` 宏）。
- `packages/builder/src/plugins/*` — 流水线插件：`storage/{local,s3,b2,github,eagle}`、`thumbnail-storage`、`geocoding`、`github-repo-sync`、`og-image-storage`。
- **静态分享图**。
  Workers 构建禁用 `og-image-storage` 上传。
  照片页由 `apps/web/plugins/vite/ssg-prerender.ts` 写入静态元数据，分享图依次使用 `ogImageUrl`、`previewUrl`、`thumbnailUrl`。
  只有启用上游插件时才上传 `.afilmory/og-images/<id>.webp`。
  浏览器端的 WebP 回退只影响运行时清单和预渲染图片，不改写分享元数据。
  站点没有 Pages Functions 或 `/og/:id` 跳转。
- **部署到 Cloudflare Workers Static Assets 项目 `mfilmory`**。
  在根目录运行 `node --import tsx scripts/cloudflare-build.ts`，部署命令为 `npx wrangler deploy`，使用根目录 `wrangler.jsonc`。
  脚本通过 Builder 的 S3 客户端复用原图桶凭据，读写构建变量 `S3_CACHE_BUCKET_NAME` 指定的独立私有 R2 桶（必填，无默认值），只读 `S3_BUCKET_NAME` 指定的原图桶。
  禁用 GitHub 同步和媒体上传插件，AVIF 和 WebP 缩略图、预览图随 `apps/web/dist` 发布，浏览器在请求首屏相册图片前选择格式。
  WebP 单独缓存于 `webp-v1/`，用 `node --import tsx scripts/cloudflare-build.ts --warm-webp` 从现有 AVIF 缓存预热。
  普通 `pnpm build` 仍走本地缓存。
  不要同时在一个工作区运行两个构建。
  缓存测试用 `node --import tsx --test scripts/check-cloudflare-build.ts`。
- **可选 WebP RSS**。保留上游 `feed-sitemap.ts` 和 `packages/utils/src/rss.ts` 生成的 `feed.xml`。仅在 Workers 的 Vite 构建完成后调用 `scripts/feed-webp.ts` 生成独立 `feed-webp.xml`，复用本地 WebP 缩略图。只提供直接 URL，不增设站内入口、自动发现标签、UA 分流或运行时路由。
- **保留的上游 Pages 部署**。`pnpm deploy:cloudflare`、`pnpm deploy:preview`、`scripts/deploy.mjs` 和 `apps/web/wrangler.jsonc` 只用于 Pages，不能用于上述 Workers 项目。
- `plugins/eslint/*` — 本地 ESLint 插件（i18n JSON、no-debug、package.json、递归排序）。

## 本 fork 相对上游的改动（改代码时注意别改回去）

- 删除 `be/`、`apps/ssr`、`apps/mobile`、`apps/site(s)`、`apps/docs`、`apps/promo` 及其 CI/Docker 文件。
- 根 `scripts/` 里 `sh` 脚本改为 Node：`preinstall.mjs`、`prepare-demo-data.mjs`（Windows 兼容）。
- 去掉 git 符号链接：manifest 直接从 `apps/web/src/data/photos-manifest.json` 读（`apps/web/plugins/vite/__internal__/constants.ts` 用 `fileURLToPath`）；`zeroperl.wasm` 改为从 `@6over3/zeroperl-ts/zeroperl.wasm?url` 引入。
- `apps/web/vite.config.ts` 的页面 glob 必须保持 POSIX 路径（`toPosixPath`）。Windows 下用原生路径拼 glob 会匹配到 0 个页面，静默生成空 `generated-routes.ts`，页面白屏且没有任何报错。
- `apps/web/src/modules/gallery/PageFooter.tsx` 的 `@config` 导入是修过的（上游是坏的 `~/../../site.config`）；不要按上游原样 merge 回去。
- `packages/data` 只导出 `PhotoLoader`（`./manifest` 导出已删除）。
- 根 `package.json` 只剩静态站相关脚本；`@afilmory/*` 包名保持不变（方便与上游对齐代码）。
- **社交/会话代码已删除（TECH-90）**：`injectConfig.useApi/useCloud/useNext`、`SessionProvider`、
  `withCloud`、`@tanstack/react-query`、`modules/social/{comments,Reaction}`、`lib/api/*`、
  `lib/client.ts`、`lib/tracker.ts` 全部不存在；不要再按上游原样 merge 回来。分享弹窗
  （`modules/social/ShareModal.tsx`，复制链接/系统分享/下载）保留。`@afilmory/sdk` 包本身还在
  `packages/sdk`，但 `apps/web` 已不依赖它。

## 代码规范（沿用上游）

- **UI 只用语义 token**：`text-text-*`、`bg-fill-*`、`bg-material-*`、`border-accent/20`；不要裸 hex / `gray-*`。深色模式唯一，不做主题切换。
- 空间动效用 `Spring.presets.*`（`@afilmory/utils`），不要新写 `cubic-bezier`。
- 图标用 `i-mingcute-*`，不要新增 `lucide-react`。
- i18n：`locales/app/*.json` 扁平 key + `.` 分隔；先改 `en.json`，其他语言由 ESLint 自动裁剪；禁止 `a.b` 与 `a.b.c` 同时存在。
- 没有 feature flag、没有向后兼容 shim —— 直接改代码。
- TypeScript 严格模式，`pnpm type-check` 必须通过；提交前跑 `pnpm lint`。

## 文档与生成物一致性（改代码前必查）

同一个事实在仓库里通常有多处描述：`README.md`、本文件、`scripts/*` 的注释与提示文案、`.github/workflows/*`、以及模板 `builder.config.default.ts`。改动下列内容时，必须先用 grep 找出所有引用并一起更新，不能只提交最小 diff：

- 删除、重命名，或把某个**已跟踪文件**改成「构建生成 + gitignore」
- 改变脚本语义或提示文案（例如 `deploy.mjs --skip-build` 依赖仓库里已有的 dist）
- 改变部署/CI 路径的前置条件（例如 `deploy.mjs --skip-build` 依赖仓库里的生成物）
- 修改真正在用的 `builder.config.ts`，而模板 `builder.config.default.ts` 没有同步

提交前至少跑一次（把 `<pattern>` 换成被删/改名/改语义的对象）：

```bash
git grep -n "<pattern>" -- ':!node_modules' ':!apps/web/dist'
```

- 多 commit 或 squash 后，检查 PR body 与最终 diff 是否一致。

判据：README、AGENTS.md、脚本输出、模板、CI 必须与代码行为描述同一套事实；“生成物是否入库”只能有一个结论。反例：`functions/_middleware.ts` 早已删除、站点改成纯静态 SSG 后，README/AGENTS 仍写“需要根目录跑 wrangler”、`deploy.mjs --skip-build` 仍去补生成中间件。

## 已知遗留 / 下一步

- **`--dry-run` 行为说明**：`packages/builder/src/builder/builder.ts` 在 `dryRun` 时仍调用 `ensurePluginsReady()`（使 `thumbnail-storage` / `og-image-storage` 在 `onInit` 注册 `.afilmory/` 排除前缀），同时置 `pluginHooksEnabled = false` 禁用所有插件钩子副作用，因此 `--dry-run` 的照片计数与真实构建一致且不写文件。

- 分享图不再经过 Satori/resvg：`packages/renderer`（`@afilmory/og-renderer`）与 `packages/builder/assets/og` 的中文字体已随「照片直放」方案一起删掉。图片由 `og-image-storage/photo-og.ts` 用 sharp 从 2560px 占位图缩放，文案由 `photo-text.ts` 生成；要回到「设计卡片」方案得从 git 历史里取回这两块。

## 合并上游时的检查清单

### 双上游同步顺序

- `origin` 指向 `Cysime/mfilmory`，本地 `main` 跟踪 `origin/main`。
  同步任务不包含推送或部署，除非用户明确要求。
- `upstream` 指向 `Enter-tainer/mfilmory`，优先检查这个静态前端 fork。
  只有审查完整差异并确认没有恢复已删除功能后，才考虑合并整个候选范围。
- `afilmory` 指向 `Afilmory/Afilmory`，仅用于查阅和选择性移植。**禁止直接 merge、pull 或 rebase 到原项目主线，禁止用原项目整目录覆盖当前实现。**

先运行 `git status -sb` 和 `git remote -v`，核对 [README 的远端配置](README.md#与上游同步)。
不要覆盖现有工作区改动。
分别运行 `git fetch --no-tags upstream main` 和 `git fetch --no-tags afilmory main`。
按本次目标用 `git merge-base HEAD <remote>/main` 确定共同祖先，用 `git diff --stat HEAD...<remote>/main` 看上游增量，不硬编码历史基线。

在独立分支或工作树评估。
先用 `git cherry -v HEAD <remote>/main` 排查等价补丁，再对照源码、调用点和测试确认直接上游是否已移植同一功能。
路径过滤只用于发现候选，选定后必须查看完整 `git show <sha>`。
纯独立提交可用 `git cherry-pick -x <sha>`，混合提交仅移植必要代码和测试并注明来源。
不要为通过编译恢复已删除依赖。

### 禁止随同步恢复的内容

- `be/`、`apps/ssr`、`apps/mobile`、`apps/site`、`apps/sites`、`apps/docs`、`apps/landing`、`apps/promo`，以及对应的后台语言包、原项目专用文档、`.specstory/`、Docker 和专用 CI。
  保留本 fork 的图片质量、分享图、性能资料与静态站 CI。
- 登录、会话、后台、计费、评论、点赞、追踪及其 API 客户端。
  不要恢复 Web 端的 `@afilmory/sdk`、`@tanstack/react-query`、`swr` 或 `immer` 依赖。
  保留独立 SDK 包和复制链接、系统分享、下载功能。
- `packages/renderer`、旧 OG 字体、Pages Functions、`_routes.json`、分享图中间件和 `/og/:id` 跳转。
  保留 Vite 构建期 SSG 和静态分享元数据。

记录同步前的 HEAD。
检查 `git diff --name-status <同步前SHA> HEAD` 和未提交差异，特别检查无冲突新增的文件、工作区成员、依赖、锁文件和 CI。
单独审查 `LICENSE` 与署名变化，勿随功能补丁自动替换。
发现越界内容时缩小补丁范围，避免误删本地已有文件。

### 兼容性检查

即使 Git 能自动合并，也要按变更范围核对以下行为。

| 上游涉及的文件或行为                               | 本 fork 需要保留和验证的内容                                                                                                                                                                                   |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/webgl-viewer`、`packages/photo-canvas`   | 保留 AVIF Ultra HDR 增益图、广色域处理和相关测试。画布纹理策略须与本 fork 的 500px 缩略图一致。                                                                                                                |
| 部署脚本、Wrangler、站点配置                       | 保留根目录 `wrangler.jsonc`、`config.json` 的本站设置和 `scripts/cloudflare-build.ts` 入口。不要用 Pages 的部署命令覆盖 Workers 配置。                                                                         |
| `env.ts`、`.env.template`、Builder 存储和插件      | 保留 `S3_CACHE_BUCKET_NAME` 必填且与原图桶不同的校验。复核插件名，确保 Workers 仍禁用 GitHub 同步、缩略图和 OG 图上传。Builder 初始化前设置临时工作目录和 `MFILMORY_NO_ORIGINAL_CACHE`。                       |
| Builder 文件名、清单、签名或增量判断               | 对照 `buildWithCache` 的恢复路径和索引字段。缩略图与预览图必须成对校验，避免缺预览图时仍跳过照片。不要无故修改来源标识或 `mfilmory/v1/`，否则旧缓存无法命中。                                                  |
| 图片编码、尺寸或 URL                               | 核对 `prepareWebp`、`scripts/first-paint.ts` 和 `apps/web/src/lib/image-format.ts` 的路径匹配规则，确保内嵌探测样本与 AVIF 编码一致。AVIF 内容变化会自动触发新转码。仅改变 WebP 编码策略时，单独升级 `webpPrefix`，保留 AVIF 缓存，并同步文档和测试。            |
| `apps/web/src/main.tsx`、PhotoLoader、SSG 或预加载 | 保留 Workers 构建后处理 `scripts/first-paint.ts`。ArkWeb 直接选 WebP，其余浏览器先用内嵌图片检测。预加载、预渲染图片和清单共享选择结果，再调用 `photoLoader.init` 和 `hydrateRoot`。若上游新增 `srcset`、`picture` 或其他图片来源，检查是否绕过了地址替换。普通构建不应请求未生成的 WebP。 |

若上游改动 `manifest-inject.ts`、`ssg-prerender.ts` 或新增静态路由，复核 `prepareStaticPages` 对首页、地图页和照片页的覆盖。检查实际产物中的图片预加载链接和 `img` 标签，确保浏览器在格式确定前不会从 `href` 或 `src` 发起相册 AVIF 请求。保留 `noscript` 的 WebP 和原始分享元数据。

若上游修改 RSS 模板、频道地址或缩略图 URL，检查 `scripts/feed-webp.ts` 的匹配规则。对照两份 XML，除本站缩略图 `enclosure` 的 URL 扩展名和 MIME 类型外，其他内容应一致。确认所有 WebP 引用在 `dist/thumbnails/` 中存在，原订阅按钮仍指向 `/feed.xml`。

合并后的验证顺序如下。

1. 运行 `node --import tsx --test scripts/check-cloudflare-build.ts`，检查缓存恢复、损坏修复和地址替换。
2. 涉及 Workers 流程时，在有凭据的环境运行完整构建。
   此步骤会读写缓存桶，不会部署。
   确认 `apps/web/dist/{thumbnails,previews}` 中每个 AVIF 都有对应 WebP。
   数据与参数不变时，第二次构建应处理 0 张照片、上传 0 份 AVIF 和 WebP。
3. 分别验证 AVIF 正常、解码失败和 ArkWeb UA 三种情况。后两者从首个请求起就应使用 WebP，ArkWeb 还应跳过内嵌探测。
   检查首页、点击看大图、直接刷新 `/photos/<id>` 和相邻照片预加载，确认图片可见、原图 URL 未改写、控制台无水合错误。
4. 构建后运行 `pnpm type-check`，提交前运行 `pnpm lint` 并复查差异。
   不要提交凭据、图片缓存、清单或 `dist`。
