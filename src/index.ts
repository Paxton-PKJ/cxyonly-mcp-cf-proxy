import { env } from "cloudflare:workers";
import {
	buildCachedJsonRpcBody,
	classifyMcpRequest,
	getStaticCacheStats,
	lookupStaticCache,
	storeStaticCache,
} from "./cache.ts";

interface WorkerEnv {
	KV: KVNamespace;
	DB?: D1Database;
	PROXY_PASSCODE: string;
	UPSTREAM_MCP_URL: string;
	UPSTREAM_TOKEN_URL: string;
	DEBUG_OAUTH?: string;
}

interface RegisteredClient {
	client_id: string;
	client_name?: string;
	redirect_uris: string[];
	token_endpoint_auth_method: "none" | "client_secret_basic" | "client_secret_post";
	client_secret_hash?: string;
	created_at: number;
}

interface AuthCodeRecord {
	client_id: string;
	redirect_uri: string;
	scope: string;
	code_challenge?: string;
	code_challenge_method?: string;
	resource?: string;
}

interface ProxyTokenRecord {
	client_id: string;
	scope: string;
}

interface UpstreamTokenRecord {
	client_id: string;
	access_token: string;
	refresh_token?: string;
	expires_at: number;
	scope?: string;
	updated_at?: string;
}

const SUPPORTED_SCOPES = ["learning.read", "learning.write", "learning.notes.write"];
const UPSTREAM_KV_KEY = "upstream_cxyonly";
const ACCESS_TTL_SECONDS = 3600;
const REFRESH_TTL_SECONDS = 60 * 60 * 24 * 90; // 90 days

function getEnv(): WorkerEnv {
	return env as unknown as WorkerEnv;
}

function corsHeaders(extra?: Record<string, string>): Headers {
	const headers = new Headers({
		"Access-Control-Allow-Origin": "*",
		"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
		"Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
		"Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate, Retry-After, X-Mcp-Cache",
	});
	if (extra) {
		for (const [k, v] of Object.entries(extra)) {
			headers.set(k, v);
		}
	}
	return headers;
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
	const headers = corsHeaders({
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		...extraHeaders,
	});
	return new Response(JSON.stringify(data), { status, headers });
}

function oauthError(error: string, errorDescription: string, status = 400): Response {
	return jsonResponse({ error, error_description: errorDescription }, status);
}

function htmlResponse(html: string, status = 200): Response {
	return new Response(html, {
		status,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function toBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) {
		binary += String.fromCharCode(b);
	}
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function randomToken(prefix: string, byteLength = 32): string {
	const bytes = new Uint8Array(byteLength);
	crypto.getRandomValues(bytes);
	return `${prefix}${toBase64Url(bytes)}`;
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
	const encoded = new TextEncoder().encode(input);
	const digest = await crypto.subtle.digest("SHA-256", encoded);
	return new Uint8Array(digest);
}

async function sha256Hex(input: string): Promise<string> {
	const bytes = await sha256Bytes(input);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Base64Url(input: string): Promise<string> {
	return toBase64Url(await sha256Bytes(input));
}

async function timingSafeEqual(a: string, b: string): Promise<boolean> {
	const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
	let diff = 0;
	for (let i = 0; i < ha.length; i++) {
		diff |= ha[i] ^ hb[i];
	}
	return diff === 0;
}

function isAllowedRedirectUri(uri: string): boolean {
	try {
		const parsed = new URL(uri);
		if (parsed.protocol === "https:") return true;
		if (
			parsed.protocol === "http:" &&
			(parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
		) {
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

async function parseTokenRequestBody(request: Request): Promise<Record<string, string>> {
	const contentType = request.headers.get("content-type") || "";
	const raw = await request.text();
	if (contentType.includes("application/json")) {
		const parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (typeof v === "string") out[k] = v;
		}
		return out;
	}
	const params = new URLSearchParams(raw);
	const out: Record<string, string> = {};
	for (const [k, v] of params.entries()) {
		out[k] = v;
	}
	return out;
}

function extractClientCredentials(request: Request, body: Record<string, string>): { clientId?: string; clientSecret?: string } {
	const auth = request.headers.get("authorization");
	if (auth && /^basic\s+/i.test(auth)) {
		try {
			const decoded = atob(auth.replace(/^basic\s+/i, "").trim());
			const idx = decoded.indexOf(":");
			if (idx !== -1) {
				const basicId = decodeURIComponent(decoded.slice(0, idx));
				const basicSecret = decodeURIComponent(decoded.slice(idx + 1));
				return {
					clientId: basicId || body.client_id,
					clientSecret: basicSecret || body.client_secret,
				};
			}
		} catch {
			return {
				clientId: body.client_id,
				clientSecret: body.client_secret,
			};
		}
	}
	return {
		clientId: body.client_id,
		clientSecret: body.client_secret,
	};
}

async function appendDebugEvent(kv: KVNamespace, event: Record<string, unknown>): Promise<void> {
	try {
		const raw = await kv.get("debug_events");
		const list = raw ? (JSON.parse(raw) as Array<Record<string, unknown>>) : [];
		list.unshift({ ts: new Date().toISOString(), ...event });
		if (list.length > 25) list.length = 25;
		await kv.put("debug_events", JSON.stringify(list), { expirationTtl: 3600 });
	} catch {
		// Ignore telemetry write errors
	}
}

async function verifyClientAuth(
	client: RegisteredClient,
	providedSecret?: string,
): Promise<boolean> {
	if (client.token_endpoint_auth_method === "none") {
		return true;
	}
	if (!client.client_secret_hash || !providedSecret) {
		return false;
	}
	return timingSafeEqual(await sha256Hex(providedSecret), client.client_secret_hash);
}

function renderAuthorizePage(opts: {
	clientName: string;
	redirectHost: string;
	scope: string;
	upstreamReady: boolean;
	errorMsg?: string;
	params: Record<string, string>;
}): Response {
	const hiddenInputs = Object.entries(opts.params)
		.map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`)
		.join("\n");
	const statusBanner = opts.upstreamReady
		? `<div class="badge ok">上游大观园账号凭证已就绪</div>`
		: `<div class="badge warn">提示：尚未检测到上游大观园 Token，授权后仍需运行本地 login 脚本写入 KV</div>`;
	const errorHtml = opts.errorMsg
		? `<div class="error">${escapeHtml(opts.errorMsg)}</div>`
		: "";

	return htmlResponse(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>授权连接到大观园 MCP</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #e2e8f0; padding: 16px; }
    .card { width: 100%; max-width: 420px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 24px; box-sizing: border-box; box-shadow: 0 20px 50px rgba(0,0,0,.35); }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 13px; color: #94a3b8; line-height: 1.5; margin: 0 0 16px; }
    .meta { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 12px; font-size: 13px; margin-bottom: 14px; }
    .meta div { margin: 4px 0; word-break: break-all; }
    .badge { font-size: 12px; padding: 8px 10px; border-radius: 8px; margin-bottom: 14px; }
    .badge.ok { background: rgba(16,185,129,.14); color: #6ee7b7; border: 1px solid rgba(16,185,129,.35); }
    .badge.warn { background: rgba(245,158,11,.14); color: #fcd34d; border: 1px solid rgba(245,158,11,.35); }
    .error { background: rgba(239,68,68,.15); color: #fca5a5; border: 1px solid rgba(239,68,68,.4); padding: 10px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
    label { display: block; font-size: 13px; margin-bottom: 6px; color: #cbd5e1; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; margin-bottom: 14px; }
    button { width: 100%; padding: 11px; border: 0; border-radius: 8px; background: #3b82f6; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { background: #2563eb; }
  </style>
</head>
<body>
  <div class="card">
    <h1>大观园 MCP 中转授权</h1>
    <p>第三方 AI 客户端正在请求访问你的大观园 MCP 中转服务，请输入代理口令以确认授权。</p>
    ${statusBanner}
    <div class="meta">
      <div><strong>客户端：</strong>${escapeHtml(opts.clientName)}</div>
      <div><strong>回调域名：</strong>${escapeHtml(opts.redirectHost)}</div>
      <div><strong>权限范围：</strong>${escapeHtml(opts.scope)}</div>
    </div>
    ${errorHtml}
    <form method="POST" action="/oauth/authorize">
      ${hiddenInputs}
      <label for="passcode">代理访问口令</label>
      <input id="passcode" name="passcode" type="password" autocomplete="current-password" required autofocus placeholder="输入你的 PROXY_PASSCODE" />
      <button type="submit">确认授权并跳转回客户端</button>
    </form>
  </div>
</body>
</html>`);
}

async function handleRegister(request: Request, kv: KVNamespace): Promise<Response> {
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return oauthError("invalid_client_metadata", "Invalid JSON body");
	}

	const redirectUrisRaw = body.redirect_uris;
	if (!Array.isArray(redirectUrisRaw) || redirectUrisRaw.length === 0) {
		return oauthError("invalid_redirect_uri", "redirect_uris must be a non-empty array");
	}
	const redirectUris: string[] = [];
	for (const item of redirectUrisRaw) {
		if (typeof item !== "string" || !isAllowedRedirectUri(item)) {
			return oauthError("invalid_redirect_uri", `Unsupported redirect_uri: ${String(item)}`);
		}
		redirectUris.push(item);
	}

	const requestedAuthMethod = body.token_endpoint_auth_method;
	let authMethod: RegisteredClient["token_endpoint_auth_method"] = "client_secret_post";
	if (requestedAuthMethod === "none" || requestedAuthMethod === "client_secret_basic" || requestedAuthMethod === "client_secret_post") {
		authMethod = requestedAuthMethod;
	} else if (typeof requestedAuthMethod === "string") {
		return oauthError("invalid_client_metadata", `Unsupported token_endpoint_auth_method: ${requestedAuthMethod}`);
	}

	const clientId = randomToken("cli_", 18);
	const clientName = typeof body.client_name === "string" ? body.client_name.slice(0, 120) : "MCP Client";
	const issuedAt = Math.floor(Date.now() / 1000);

	const record: RegisteredClient = {
		client_id: clientId,
		client_name: clientName,
		redirect_uris: redirectUris,
		token_endpoint_auth_method: authMethod,
		created_at: issuedAt,
	};

	const responsePayload: Record<string, unknown> = {
		client_id: clientId,
		client_id_issued_at: issuedAt,
		client_name: clientName,
		redirect_uris: redirectUris,
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		token_endpoint_auth_method: authMethod,
	};

	if (authMethod !== "none") {
		const clientSecret = randomToken("sec_", 24);
		record.client_secret_hash = await sha256Hex(clientSecret);
		responsePayload.client_secret = clientSecret;
		responsePayload.client_secret_expires_at = 0;
	}

	await kv.put(`client_${clientId}`, JSON.stringify(record));
	return jsonResponse(responsePayload, 201);
}

async function handleAuthorize(request: Request, url: URL, envVars: WorkerEnv): Promise<Response> {
	let rawParams: Record<string, string> = {};
	if (request.method === "GET") {
		for (const [k, v] of url.searchParams.entries()) {
			rawParams[k] = v;
		}
	} else {
		rawParams = await parseTokenRequestBody(request);
	}

	const clientId = rawParams.client_id || "";
	const redirectUri = rawParams.redirect_uri || "";
	const responseType = rawParams.response_type || "";
	const scope = rawParams.scope || SUPPORTED_SCOPES.join(" ");
	const state = rawParams.state || "";
	const codeChallenge = rawParams.code_challenge || "";
	const codeChallengeMethod = rawParams.code_challenge_method || "";
	const resource = rawParams.resource || "";

	if (!clientId || !redirectUri) {
		return htmlResponse("<h3>Invalid OAuth request: missing client_id or redirect_uri.</h3>", 400);
	}
	if (responseType !== "code") {
		return htmlResponse("<h3>Unsupported response_type: only code is supported.</h3>", 400);
	}
	if (codeChallenge && codeChallengeMethod && codeChallengeMethod !== "S256") {
		return htmlResponse("<h3>Unsupported code_challenge_method: only S256 is supported.</h3>", 400);
	}

	const clientRaw = await envVars.KV.get(`client_${clientId}`);
	if (!clientRaw) {
		return htmlResponse("<h3>Unknown client_id. Please reconnect from your MCP client.</h3>", 400);
	}
	const client = JSON.parse(clientRaw) as RegisteredClient;
	if (!client.redirect_uris.includes(redirectUri)) {
		return htmlResponse("<h3>redirect_uri does not match registered client.</h3>", 400);
	}

	const upstreamReady = Boolean(await envVars.KV.get(UPSTREAM_KV_KEY));
	const redirectHost = new URL(redirectUri).host;
	const formParams: Record<string, string> = {
		client_id: clientId,
		redirect_uri: redirectUri,
		response_type: responseType,
		scope,
		...(state ? { state } : {}),
		...(codeChallenge ? { code_challenge: codeChallenge } : {}),
		...(codeChallengeMethod ? { code_challenge_method: codeChallengeMethod } : {}),
		...(resource ? { resource } : {}),
	};

	if (request.method === "GET") {
		return renderAuthorizePage({
			clientName: client.client_name || clientId,
			redirectHost,
			scope,
			upstreamReady,
			params: formParams,
		});
	}

	const passcode = rawParams.passcode || "";
	if (!envVars.PROXY_PASSCODE || !(await timingSafeEqual(passcode, envVars.PROXY_PASSCODE))) {
		return renderAuthorizePage({
			clientName: client.client_name || clientId,
			redirectHost,
			scope,
			upstreamReady,
			errorMsg: "代理口令错误，请重试。",
			params: formParams,
		});
	}

	const code = randomToken("code_", 24);
	const codeRecord: AuthCodeRecord = {
		client_id: clientId,
		redirect_uri: redirectUri,
		scope,
		...(codeChallenge ? { code_challenge: codeChallenge, code_challenge_method: codeChallengeMethod || "S256" } : {}),
		...(resource ? { resource } : {}),
	};
	await envVars.KV.put(`auth_code_${code}`, JSON.stringify(codeRecord), { expirationTtl: 300 });

	const redirectTarget = new URL(redirectUri);
	redirectTarget.searchParams.set("code", code);
	if (state) redirectTarget.searchParams.set("state", state);
	redirectTarget.searchParams.set("iss", url.origin);

	return new Response(null, {
		status: 302,
		headers: {
			Location: redirectTarget.toString(),
			"Cache-Control": "no-store",
		},
	});
}

async function handleToken(request: Request, envVars: WorkerEnv): Promise<Response> {
	let body: Record<string, string>;
	try {
		body = await parseTokenRequestBody(request);
	} catch {
		return oauthError("invalid_request", "Malformed token request body");
	}

	const grantType = body.grant_type;
	const { clientId, clientSecret } = extractClientCredentials(request, body);
	if (!clientId) {
		return oauthError("invalid_client", "Missing client_id", 401);
	}

	const clientRaw = await envVars.KV.get(`client_${clientId}`);
	if (!clientRaw) {
		return oauthError("invalid_client", "Unknown client_id", 401);
	}
	const client = JSON.parse(clientRaw) as RegisteredClient;
	if (!(await verifyClientAuth(client, clientSecret))) {
		return oauthError("invalid_client", "Client authentication failed", 401);
	}

	if (grantType === "authorization_code") {
		const code = body.code;
		const redirectUri = body.redirect_uri;
		if (!code) {
			return oauthError("invalid_request", "Missing code");
		}

		const codeKey = `auth_code_${code}`;
		const codeRaw = await envVars.KV.get(codeKey);
		if (!codeRaw) {
			return oauthError("invalid_grant", "Authorization code expired or invalid");
		}
		await envVars.KV.delete(codeKey);

		const codeRecord = JSON.parse(codeRaw) as AuthCodeRecord;
		if (codeRecord.client_id !== clientId) {
			return oauthError("invalid_grant", "client_id mismatch");
		}
		if (redirectUri && redirectUri !== codeRecord.redirect_uri) {
			return oauthError("invalid_grant", "redirect_uri mismatch");
		}
		if (codeRecord.code_challenge) {
			const verifier = body.code_verifier || "";
			if (!verifier) {
				return oauthError("invalid_grant", "Missing code_verifier");
			}
			const computed = await sha256Base64Url(verifier);
			if (computed !== codeRecord.code_challenge) {
				return oauthError("invalid_grant", "PKCE verification failed");
			}
		}

		const accessToken = randomToken("at_", 32);
		const refreshToken = randomToken("rt_", 32);
		const tokenRecord: ProxyTokenRecord = { client_id: clientId, scope: codeRecord.scope };

		const [atHash, rtHash] = await Promise.all([sha256Hex(accessToken), sha256Hex(refreshToken)]);
		await Promise.all([
			envVars.KV.put(`proxy_access_${atHash}`, JSON.stringify(tokenRecord), { expirationTtl: ACCESS_TTL_SECONDS }),
			envVars.KV.put(`proxy_refresh_${rtHash}`, JSON.stringify(tokenRecord), { expirationTtl: REFRESH_TTL_SECONDS }),
		]);

		return jsonResponse({
			access_token: accessToken,
			token_type: "Bearer",
			expires_in: ACCESS_TTL_SECONDS,
			refresh_token: refreshToken,
			scope: codeRecord.scope,
		});
	}

	if (grantType === "refresh_token") {
		const refreshToken = body.refresh_token;
		if (!refreshToken) {
			return oauthError("invalid_request", "Missing refresh_token");
		}
		const rtHash = await sha256Hex(refreshToken);
		const rtRaw = await envVars.KV.get(`proxy_refresh_${rtHash}`);
		if (!rtRaw) {
			return oauthError("invalid_grant", "Invalid or expired refresh_token");
		}
		const rtRecord = JSON.parse(rtRaw) as ProxyTokenRecord;
		if (rtRecord.client_id !== clientId) {
			return oauthError("invalid_grant", "client_id mismatch");
		}

		const newAccessToken = randomToken("at_", 32);
		const atHash = await sha256Hex(newAccessToken);
		await Promise.all([
			envVars.KV.put(`proxy_access_${atHash}`, JSON.stringify(rtRecord), { expirationTtl: ACCESS_TTL_SECONDS }),
			envVars.KV.put(`proxy_refresh_${rtHash}`, JSON.stringify(rtRecord), { expirationTtl: REFRESH_TTL_SECONDS }),
		]);

		return jsonResponse({
			access_token: newAccessToken,
			token_type: "Bearer",
			expires_in: ACCESS_TTL_SECONDS,
			refresh_token: refreshToken,
			scope: rtRecord.scope,
		});
	}

	return oauthError("unsupported_grant_type", `Unsupported grant_type: ${String(grantType)}`);
}

async function handleRevoke(request: Request, envVars: WorkerEnv): Promise<Response> {
	try {
		const body = await parseTokenRequestBody(request);
		const token = body.token;
		if (token) {
			const hash = await sha256Hex(token);
			await Promise.all([
				envVars.KV.delete(`proxy_access_${hash}`),
				envVars.KV.delete(`proxy_refresh_${hash}`),
			]);
		}
	} catch {
		// RFC 7009 allows ignoring unknown/malformed revocation targets and returning 200
	}
	return new Response(null, { status: 200, headers: corsHeaders({ "Cache-Control": "no-store" }) });
}

async function refreshUpstreamToken(
	current: UpstreamTokenRecord,
	envVars: WorkerEnv,
): Promise<UpstreamTokenRecord> {
	if (!current.refresh_token) {
		throw new Error("Upstream token expired and no refresh_token is stored");
	}
	const form = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: current.refresh_token,
		client_id: current.client_id,
	});
	const res = await fetch(envVars.UPSTREAM_TOKEN_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: form.toString(),
	});
	if (!res.ok) {
		const detail = await res.text();
		throw new Error(`Upstream token refresh failed (${res.status}): ${detail.slice(0, 300)}`);
	}
	const payload = (await res.json()) as {
		access_token: string;
		refresh_token?: string;
		expires_in?: number;
		scope?: string;
	};
	const updated: UpstreamTokenRecord = {
		client_id: current.client_id,
		access_token: payload.access_token,
		refresh_token: payload.refresh_token || current.refresh_token,
		expires_at: Date.now() + (payload.expires_in ?? 3600) * 1000,
		scope: payload.scope || current.scope,
		updated_at: new Date().toISOString(),
	};
	await envVars.KV.put(UPSTREAM_KV_KEY, JSON.stringify(updated));
	return updated;
}

async function getValidUpstreamToken(envVars: WorkerEnv, forceRefresh = false): Promise<UpstreamTokenRecord> {
	const raw = await envVars.KV.get(UPSTREAM_KV_KEY);
	if (!raw) {
		throw new Error("Upstream cxyonly.fans token not initialized in KV");
	}
	const record = JSON.parse(raw) as UpstreamTokenRecord;
	if (forceRefresh || Date.now() >= record.expires_at - 120_000) {
		return refreshUpstreamToken(record, envVars);
	}
	return record;
}

async function forwardMcpRequest(
	request: Request,
	bodyBytes: ArrayBuffer | null,
	accessToken: string,
	envVars: WorkerEnv,
): Promise<Response> {
	const headers = new Headers();
	for (const headerName of ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"]) {
		const val = request.headers.get(headerName);
		if (val) headers.set(headerName, val);
	}
	if (!headers.has("accept")) {
		headers.set("accept", "application/json, text/event-stream");
	}
	headers.set("authorization", `Bearer ${accessToken}`);

	return fetch(envVars.UPSTREAM_MCP_URL, {
		method: request.method,
		headers,
		body: bodyBytes && bodyBytes.byteLength > 0 ? bodyBytes : undefined,
	});
}

async function verifyBearerAuth(request: Request, envVars: WorkerEnv): Promise<
	| { ok: true }
	| { ok: false; reason: string }
> {
	const authHeader = request.headers.get("authorization");
	if (!authHeader?.startsWith("Bearer ")) {
		return { ok: false, reason: "Authentication required" };
	}
	const proxyToken = authHeader.slice(7).trim();
	if (!proxyToken) {
		return { ok: false, reason: "Empty Bearer token" };
	}
	const isStaticPasscode =
		Boolean(envVars.PROXY_PASSCODE) && (await timingSafeEqual(proxyToken, envVars.PROXY_PASSCODE));
	const tokenValid = isStaticPasscode
		? true
		: Boolean(await envVars.KV.get(`proxy_access_${await sha256Hex(proxyToken)}`));
	if (!tokenValid) {
		return { ok: false, reason: "Token expired or invalid" };
	}
	return { ok: true };
}

async function handleMcp(
	request: Request,
	url: URL,
	envVars: WorkerEnv,
	ctx: ExecutionContext,
): Promise<Response> {
	const unauthorized = (desc: string) =>
		jsonResponse(
			{ error: "invalid_token", error_description: desc },
			401,
			{
				"WWW-Authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp", scope="learning.read"`,
			},
		);

	const auth = await verifyBearerAuth(request, envVars);
	if (!auth.ok) {
		return unauthorized(auth.reason);
	}

	const bodyBytes =
		request.method === "POST" || request.method === "PUT" || request.method === "PATCH"
			? await request.arrayBuffer()
			: null;

	const db = envVars.DB;
	const cacheSpec = db && request.method === "POST" ? classifyMcpRequest(bodyBytes) : { cacheable: false as const };
	const cachedLookup = cacheSpec.cacheable && db ? await lookupStaticCache(db, cacheSpec) : null;

	if (cacheSpec.cacheable && cachedLookup?.status === "hit" && cachedLookup.resultJson !== undefined) {
		const hitHeaders = corsHeaders({
			"Content-Type": "application/json",
			"Cache-Control": "no-cache, no-transform",
			"X-Mcp-Cache": "HIT",
		});
		return new Response(buildCachedJsonRpcBody(cacheSpec.rpcId, cachedLookup.resultJson), {
			status: 200,
			headers: hitHeaders,
		});
	}

	let upstream: UpstreamTokenRecord;
	try {
		upstream = await getValidUpstreamToken(envVars, false);
	} catch (err) {
		if (cacheSpec.cacheable && cachedLookup?.resultJson !== undefined) {
			const staleHeaders = corsHeaders({
				"Content-Type": "application/json",
				"Cache-Control": "no-cache, no-transform",
				"X-Mcp-Cache": "STALE",
			});
			return new Response(buildCachedJsonRpcBody(cacheSpec.rpcId, cachedLookup.resultJson), {
				status: 200,
				headers: staleHeaders,
			});
		}
		return jsonResponse(
			{ error: "upstream_not_ready", error_description: err instanceof Error ? err.message : String(err) },
			503,
		);
	}

	let upstreamRes = await forwardMcpRequest(request, bodyBytes, upstream.access_token, envVars);
	if (upstreamRes.status === 401 && upstream.refresh_token) {
		try {
			await upstreamRes.body?.cancel();
			upstream = await getValidUpstreamToken(envVars, true);
			upstreamRes = await forwardMcpRequest(request, bodyBytes, upstream.access_token, envVars);
		} catch (err) {
			return jsonResponse(
				{ error: "upstream_refresh_failed", error_description: err instanceof Error ? err.message : String(err) },
				502,
			);
		}
	}

	if (
		cacheSpec.cacheable &&
		(upstreamRes.status === 429 || upstreamRes.status >= 500) &&
		cachedLookup?.resultJson !== undefined
	) {
		await upstreamRes.body?.cancel();
		const staleHeaders = corsHeaders({
			"Content-Type": "application/json",
			"Cache-Control": "no-cache, no-transform",
			"X-Mcp-Cache": "STALE",
		});
		return new Response(buildCachedJsonRpcBody(cacheSpec.rpcId, cachedLookup.resultJson), {
			status: 200,
			headers: staleHeaders,
		});
	}

	const outHeaders = corsHeaders();
	for (const headerName of ["content-type", "mcp-session-id", "cache-control", "www-authenticate", "retry-after"]) {
		const val = upstreamRes.headers.get(headerName);
		if (val) outHeaders.set(headerName, val);
	}

	if (
		cacheSpec.cacheable &&
		db &&
		upstreamRes.status === 200 &&
		(upstreamRes.headers.get("content-type") || "").includes("application/json")
	) {
		const upstreamText = await upstreamRes.text();
		outHeaders.set("X-Mcp-Cache", "MISS");
		try {
			const parsedRpc = JSON.parse(upstreamText) as {
				error?: unknown;
				result?: Record<string, unknown>;
			};
			if (
				parsedRpc &&
				!("error" in parsedRpc) &&
				parsedRpc.result &&
				typeof parsedRpc.result === "object" &&
				parsedRpc.result.isError !== true
			) {
				ctx.waitUntil(storeStaticCache(db, cacheSpec, parsedRpc.result));
			}
		} catch {
			// Ignore non-JSON or malformed payload; still return raw upstream response transparently
		}
		return new Response(upstreamText, {
			status: upstreamRes.status,
			statusText: upstreamRes.statusText,
			headers: outHeaders,
		});
	}

	outHeaders.set("X-Mcp-Cache", "BYPASS");
	return new Response(upstreamRes.body, {
		status: upstreamRes.status,
		statusText: upstreamRes.statusText,
		headers: outHeaders,
	});
}

export default {
	async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
		if (request.method === "OPTIONS") {
			return new Response(null, { status: 204, headers: corsHeaders() });
		}

		const envVars = getEnv();
		const url = new URL(request.url);
		const path = url.pathname;
		const logRequest = async (res: Response, extra?: Record<string, unknown>) => {
			if (path === "/") return;
			let detail: string | undefined;
			if (res.status >= 400 && res.headers.get("content-type")?.includes("application/json")) {
				try {
					detail = (await res.clone().text()).slice(0, 240);
				} catch {
					// Ignore clone failure
				}
			}
			const evt = {
				method: request.method,
				path,
				status: res.status,
				ua: (request.headers.get("user-agent") || "").slice(0, 60),
				...(detail ? { detail } : {}),
				...extra,
			};
			console.log(JSON.stringify(evt));
			if (envVars.DEBUG_OAUTH === "true") {
				await appendDebugEvent(envVars.KV, evt);
			}
		};

		if (path === "/" && request.method === "GET") {
			const upstreamConfigured = Boolean(await envVars.KV.get(UPSTREAM_KV_KEY));
			return jsonResponse({
				ok: true,
				service: "cxy-math-mcp-proxy",
				mcp_endpoint: `${url.origin}/mcp`,
				upstream_configured: upstreamConfigured,
				d1_cache_enabled: Boolean(envVars.DB),
			});
		}

		let res: Response;
		if (path === "/cache/stats" && request.method === "GET") {
			const auth = await verifyBearerAuth(request, envVars);
			if (!auth.ok) {
				res = oauthError("invalid_token", auth.reason, 401);
			} else if (!envVars.DB) {
				res = jsonResponse({ d1_cache_enabled: false });
			} else {
				const stats = await getStaticCacheStats(envVars.DB);
				res = jsonResponse({ d1_cache_enabled: true, stats });
			}
		} else if (
			(path === "/.well-known/oauth-protected-resource" ||
				path === "/.well-known/oauth-protected-resource/mcp") &&
			request.method === "GET"
		) {
			res = jsonResponse({
				resource: `${url.origin}/mcp`,
				authorization_servers: [url.origin],
				bearer_methods_supported: ["header"],
				scopes_supported: SUPPORTED_SCOPES,
			});
		} else if (
			(path === "/.well-known/oauth-authorization-server" ||
				path === "/.well-known/openid-configuration") &&
			request.method === "GET"
		) {
			res = jsonResponse({
				issuer: url.origin,
				authorization_endpoint: `${url.origin}/oauth/authorize`,
				token_endpoint: `${url.origin}/oauth/token`,
				registration_endpoint: `${url.origin}/oauth/register`,
				revocation_endpoint: `${url.origin}/oauth/revoke`,
				scopes_supported: SUPPORTED_SCOPES,
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
				authorization_response_iss_parameter_supported: true,
			});
		} else if (path === "/oauth/register" && request.method === "POST") {
			res = await handleRegister(request, envVars.KV);
		} else if (path === "/oauth/authorize" && (request.method === "GET" || request.method === "POST")) {
			res = await handleAuthorize(request, url, envVars);
		} else if (path === "/oauth/token" && request.method === "POST") {
			res = await handleToken(request, envVars);
		} else if (path === "/oauth/revoke" && request.method === "POST") {
			res = await handleRevoke(request, envVars);
		} else if (path === "/mcp") {
			res = await handleMcp(request, url, envVars, ctx);
		} else {
			res = jsonResponse({ error: "not_found" }, 404);
		}

		ctx.waitUntil(
			logRequest(res, {
				hasAuth: Boolean(request.headers.get("authorization")),
				hasState: url.searchParams.has("state"),
				stateLen: (url.searchParams.get("state") || "").length,
			}),
		);
		return res;
	},
} satisfies ExportedHandler;
