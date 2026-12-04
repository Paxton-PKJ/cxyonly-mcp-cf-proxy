import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

try {
	process.loadEnvFile?.(".env");
} catch {
	// .env is optional if environment variables are passed directly
}

const KV_NAMESPACE_ID = process.env.KV_NAMESPACE_ID?.trim() || "";
const CUSTOM_DOMAIN = process.env.CUSTOM_DOMAIN?.trim() || "";
const UPSTREAM_ORIGIN = new URL(process.env.UPSTREAM_MCP_URL?.trim() || "https://cxyonly.fans/mcp").origin;

const KV_KEY = "upstream_cxyonly";
const REGISTER_URL = `${UPSTREAM_ORIGIN}/api/oauth/register`;
const AUTHORIZE_URL = `${UPSTREAM_ORIGIN}/api/oauth/authorize`;
const TOKEN_URL = process.env.UPSTREAM_TOKEN_URL?.trim() || `${UPSTREAM_ORIGIN}/api/oauth/token`;
const RESOURCE_URL = process.env.UPSTREAM_MCP_URL?.trim() || `${UPSTREAM_ORIGIN}/mcp`;
const SCOPES = process.env.UPSTREAM_SCOPES?.trim() || "learning.read learning.write learning.notes.write";

if (!KV_NAMESPACE_ID || KV_NAMESPACE_ID === "your_kv_namespace_id_here") {
	console.error("错误：未设置有效的 KV_NAMESPACE_ID。请先复制 .env.example 为 .env 并填入你的 Cloudflare KV Namespace ID。");
	process.exit(1);
}

function base64Url(buf) {
	return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function openBrowser(targetUrl) {
	if (process.platform === "win32") {
		spawn("powershell.exe", ["-NoProfile", "-Command", "Start-Process $env:OAUTH_TARGET_URL"], {
			stdio: "ignore",
			detached: true,
			env: { ...process.env, OAUTH_TARGET_URL: targetUrl },
		}).unref();
	} else if (process.platform === "darwin") {
		spawn("open", [targetUrl], { stdio: "ignore", detached: true }).unref();
	} else {
		spawn("xdg-open", [targetUrl], { stdio: "ignore", detached: true }).unref();
	}
}

async function main() {
	let callbackResolve;
	let callbackReject;
	const callbackPromise = new Promise((resolve, reject) => {
		callbackResolve = resolve;
		callbackReject = reject;
	});

	const state = base64Url(crypto.randomBytes(24));
	const codeVerifier = base64Url(crypto.randomBytes(32));
	const codeChallenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());

	const server = http.createServer((req, res) => {
		const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
		if (reqUrl.pathname !== "/callback") {
			res.writeHead(404);
			res.end("Not Found");
			return;
		}
		const error = reqUrl.searchParams.get("error");
		if (error) {
			const desc = reqUrl.searchParams.get("error_description") || error;
			res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
			res.end(`<h3>授权失败：${desc}</h3><p>可以关闭此页面并返回终端查看详情。</p>`);
			callbackReject(new Error(`Authorization failed: ${desc}`));
			return;
		}
		const code = reqUrl.searchParams.get("code");
		const returnedState = reqUrl.searchParams.get("state");
		if (!code || returnedState !== state) {
			res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
			res.end("<h3>无效的回调参数（code 或 state 不匹配）</h3>");
			callbackReject(new Error("Invalid callback code or state mismatch"));
			return;
		}
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		res.end("<h3>OAuth 登录成功！</h3><p>正在把 Token 写入 Cloudflare KV，你可以关闭此标签页返回终端。</p>");
		callbackResolve(code);
	});

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;
	const redirectUri = `http://127.0.0.1:${port}/callback`;

	try {
		console.log(`1/4 正在向 ${REGISTER_URL} 注册本地临时回环回调 (${redirectUri})...`);
		const regRes = await fetch(REGISTER_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: "cxyonly-mcp-cf-proxy",
				redirect_uris: [redirectUri],
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
				scope: SCOPES,
			}),
		});
		if (!regRes.ok) {
			throw new Error(`Client registration failed (${regRes.status}): ${await regRes.text()}`);
		}
		const regData = await regRes.json();
		const clientId = regData.client_id;
		if (!clientId) {
			throw new Error(`Missing client_id in registration response: ${JSON.stringify(regData)}`);
		}

		const authUrl = new URL(AUTHORIZE_URL);
		authUrl.searchParams.set("client_id", clientId);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", SCOPES);
		authUrl.searchParams.set("state", state);
		authUrl.searchParams.set("code_challenge", codeChallenge);
		authUrl.searchParams.set("code_challenge_method", "S256");
		authUrl.searchParams.set("resource", RESOURCE_URL);

		console.log("2/4 正在打开浏览器进行登录授权...");
		console.log(`如果浏览器没有自动打开，请手动复制访问：\n${authUrl.toString()}\n`);
		openBrowser(authUrl.toString());

		const code = await callbackPromise;
		console.log("3/4 已收到授权回调，正在换取 Access Token 与 Refresh Token...");

		const tokenForm = new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: clientId,
			code_verifier: codeVerifier,
			resource: RESOURCE_URL,
		});
		const tokenRes = await fetch(TOKEN_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
			},
			body: tokenForm.toString(),
		});
		if (!tokenRes.ok) {
			throw new Error(`Token exchange failed (${tokenRes.status}): ${await tokenRes.text()}`);
		}
		const tokenData = await tokenRes.json();
		const record = {
			client_id: clientId,
			access_token: tokenData.access_token,
			refresh_token: tokenData.refresh_token || "",
			expires_at: Date.now() + (tokenData.expires_in ?? 3600) * 1000,
			scope: tokenData.scope || SCOPES,
			updated_at: new Date().toISOString(),
		};

		const tmpFile = path.join(os.tmpdir(), `cxy-upstream-${Date.now()}.json`);
		fs.writeFileSync(tmpFile, JSON.stringify(record), "utf8");
		try {
			console.log(`4/4 正在将 Token 写入 Cloudflare KV (${KV_NAMESPACE_ID} / ${KV_KEY})...`);
			const envCopy = { ...process.env };
			const existingNodeOpts = envCopy.NODE_OPTIONS ? `${envCopy.NODE_OPTIONS} ` : "";
			if (!existingNodeOpts.includes("--dns-result-order=ipv4first")) {
				envCopy.NODE_OPTIONS = `${existingNodeOpts}--dns-result-order=ipv4first`;
			}
			let putOk = false;
			for (let attempt = 1; attempt <= 3; attempt++) {
				const putResult = spawnSync(
					"cf",
					["kv", "keys", "put", KV_KEY, "--namespace-id", KV_NAMESPACE_ID, "--file", tmpFile],
					{ stdio: "inherit", shell: true, env: envCopy },
				);
				if (putResult.status === 0) {
					putOk = true;
					break;
				}
				if (attempt < 3) {
					console.warn(`写入 KV 第 ${attempt} 次失败，2 秒后自动重试...`);
					await new Promise((r) => setTimeout(r, 2000));
				}
			}
			if (!putOk) {
				throw new Error("cf kv keys put 连续 3 次失败（若本地代理网络抖动，请检查网络后重试 npm run login）");
			}
		} finally {
			fs.rmSync(tmpFile, { force: true });
		}

		const targetEndpoint = CUSTOM_DOMAIN ? `https://${CUSTOM_DOMAIN}/mcp` : "https://<你的Worker域名>/mcp";
		console.log("\n完成！上游 Token 已写入 Cloudflare KV，并支持自动刷新。");
		console.log(`现在可以去 https://gemini.google.com 添加自定义 MCP：${targetEndpoint}`);
	} finally {
		server.close();
	}
}

main().catch((err) => {
	console.error("执行失败：", err);
	process.exit(1);
});
