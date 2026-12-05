# cxyonly-mcp-cf-proxy

基于 **Cloudflare Workers + KV + D1（边缘 SQLite）** 的轻量级 **OAuth 2.1（含动态客户端注册 DCR）+ Streamable HTTP** 中转与加速网关，用于将仅允许本地回环（`127.0.0.1` / `localhost`）OAuth 回调的远程 MCP 服务（如大观园 `https://cxyonly.fans/mcp`）安全接入 **网页端 Gemini (`gemini.google.com`)**、Claude Web 等云端与本地 AI 客户端，并自动对查过的题目、解析、配图与讲义进行无损边缘缓存。

---

## 为什么需要这个中转层？

大观园等远程 MCP 端点的 OAuth 动态客户端注册接口（`/api/oauth/register`）限制了：

```json
{"error":"invalid_redirect_uri","error_description":"Only loopback HTTP redirect URIs are allowed"}
```

它仅允许本地桌面客户端使用 `http://127.0.0.1:<port>` 回调；而网页端 **Gemini (`gemini.google.com`)** 由 Google 云端发起连接，要求回调到 `https://oauth-redirect.googleusercontent.com/r/*`，直接填写原站 URL 会提示 *“未能自动向此服务器注册。请输入你的 OAuth 客户端 ID 和客户端密钥进行连接。”*

本项目通过无服务器 Cloudflare Worker 解决该问题：

```text
[1] 一次性本机登录：
    npm run login (http://127.0.0.1:<port>/callback)
      ──(OAuth 2.1 + PKCE S256)──▶ https://cxyonly.fans/api/oauth/*
      ──(将 access_token + refresh_token 存入私有 Cloudflare KV)

[2] 云端 AI 日常调用：
    gemini.google.com
      ──(DCR 自动注册 + 口令授权页 + Streamable HTTP /mcp)──▶ Cloudflare Worker (你的域名)
      ──(自动注入 Bearer Token，临期通过 refresh_token 自动续期)──▶ https://cxyonly.fans/mcp
```

---

## 核心特性

- **完整兼容 Gemini Web 自定义连接器规范**：
  - 实现 `/.well-known/oauth-protected-resource` 与 `/.well-known/oauth-authorization-server` 自动发现；
  - 实现 RFC 7591 动态客户端注册（`/oauth/register`），放行 `oauth-redirect.googleusercontent.com` 等 HTTPS 回调；
  - 支持 PKCE `S256`、`client_secret_post` / `client_secret_basic` / `none` 客户端认证，以及 RFC 9207 `iss` 回调防重放校验。
- **口令门禁保护个人数据**：在 `/oauth/authorize` 提供响应式授权确认页，必须输入你设置的 `PROXY_PASSCODE`（常量时间比对）才能签发代理 Token，防止公网扫描或未授权绑定。
- **全自动无感续期**：上游 `access_token` 临近过期（提前 2 分钟）或意外返回 `401` 时，自动使用 KV 中的 `refresh_token` 刷新并回写 KV。
- **Cloudflare D1 动静分离无损缓存（可选，强烈推荐）**：
  - 自动将所有纯静态公开内容（`question_get` 单题完整文档与解析、`learning_question_image_read` `asset://sha256/*` 题目配图、`question_search` 搜索摘要、题单目录树与知识讲义 `learning_knowledge_*`）以 Gzip 无损压缩落盘到 Cloudflare D1 SQLite（单题压缩后仅 ~1.2 KB，5GB 免费空间可容纳数十万题）。
  - 缓存命中时直接在 Cloudflare 边缘返回（`X-Mcp-Cache: HIT`，响应从 1.5–2s 降至 ~250ms），不消耗上游“500 题 / 10 分钟”滚动读取配额；上游触发 `429` 或波动时自动使用历史缓存降级兜底（`STALE`）。
  - 所有个人动态学习记录（收藏、错题、掌握度、个人笔记、练习时间线、复习计划及写操作）严格直通上游（`X-Mcp-Cache: BYPASS`），绝不污染个人状态。
- **零服务器运维**：完全运行在 Cloudflare Workers + KV + D1 免费额度内，无需自备 VPS。

---

## 快速部署指南

### 前置条件

1. Node.js `>= 22.13`
2. 已安装并登录官方 Cloudflare CLI（[`cf`](https://www.npmjs.com/package/cf)）：
   ```bash
   npm install -g cf
   cf auth login
   ```

### 1. 克隆并安装依赖

```bash
git clone https://github.com/Paxton-PKJ/cxyonly-mcp-cf-proxy.git
cd cxyonly-mcp-cf-proxy
npm install
```

### 2. 创建 Cloudflare KV 与 D1 数据库并配置 `.env`

```bash
cf kv namespaces create --title "cxyonly-mcp-kv"
cf d1 create --name cxy-math-mcp-db --primary-location-hint apac
```

复制 `.env.example` 为 `.env`，填入输出的 KV `id`、D1 `uuid`（可选，不填则仅做无缓存透明转发）以及你的自定义域名（可选，留空则使用默认 `*.workers.dev`）：

```bash
cp .env.example .env
```

```ini
WORKER_NAME=cxyonly-mcp-proxy
KV_NAMESPACE_ID=你的_KV_NAMESPACE_ID
D1_DATABASE_ID=你的_D1_DATABASE_UUID
D1_DATABASE_NAME=cxy-math-mcp-db
CUSTOM_DOMAIN=mcp.yourdomain.com
UPSTREAM_MCP_URL=https://cxyonly.fans/mcp
UPSTREAM_TOKEN_URL=https://cxyonly.fans/api/oauth/token
```

若配置了 `D1_DATABASE_ID`，执行一次表结构初始化（Worker 运行时也会幂等兜底建表）：

```bash
npm run db:init
```

### 3. 设置代理授权口令并部署 Worker

准备一个强口令作为你在 Gemini 绑定时输入的 `PROXY_PASSCODE`：

```bash
echo '{"PROXY_PASSCODE":"替换为你自己的强口令"}' > .secrets.json
cf deploy --secrets-file .secrets.json
rm .secrets.json
```

### 4. 在本机执行一次上游 OAuth 登录

```bash
npm run login
```

脚本会在本地随机回环端口监听回调并自动打开浏览器，登录 `cxyonly.fans` 点击同意授权后，自动将 `access_token` 与 `refresh_token` 写入 Cloudflare KV。

访问 `https://<你的域名>/` 返回 `"upstream_configured": true` 即表示就绪。

### 5. 添加到网页端 Gemini (`gemini.google.com`)

> **前提提示**：Google 目前要求个人 Google 账号（18+）、开启 **Gemini Apps Activity（保留活动记录）**，并在英文界面 / 支持区域下开放自定义 MCP 入口（也可访问 `https://gemini.google.com/devmode` 调试）。

1. 打开 [gemini.google.com](https://gemini.google.com) → **Settings（设置）** → **Connected Apps（已连接的应用）**。
2. 点击添加自定义 MCP 应用，填入：
   ```text
   https://<你的域名>/mcp
   ```
3. 在弹出的**“MCP 中转授权”**页面输入第 3 步设置的 `PROXY_PASSCODE` 并确认，即可完成关联。

### （可选）在本地 CLI / IDE 中直接通过静态 Bearer 连接

支持标准 HTTP Header 的本地客户端（如 Antigravity `mcp_config.json`）也可以跳过 OAuth 交互，直接将 `PROXY_PASSCODE` 作为 `Authorization: Bearer <PROXY_PASSCODE>` 请求头使用：

```json
{
  "mcpServers": {
    "cxy-math-mcp": {
      "type": "http",
      "url": "https://<你的域名>/mcp",
      "headers": {
        "Authorization": "Bearer <你的 PROXY_PASSCODE>"
      }
    }
  }
}
```

---

## 安全说明

- `.env` 与任何临时密钥文件均已在 `.gitignore` 中排除，切勿将 `PROXY_PASSCODE` 或上游 Token 提交至公开仓库。
- Worker 内部仅存储客户端密钥与代理 Token 的 `SHA-256` 哈希值，不落盘明文代理令牌。

## License

[MIT](./LICENSE)
