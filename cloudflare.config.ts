import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

declare const process: {
	env: Record<string, string | undefined>;
	loadEnvFile?: (path?: string) => void;
};

try {
	process.loadEnvFile?.(".env");
} catch {
	// .env is optional (e.g. during CI or type generation)
}

const workerName = process.env.WORKER_NAME?.trim() || "cxyonly-mcp-proxy";
const kvNamespaceId = process.env.KV_NAMESPACE_ID?.trim() || "00000000000000000000000000000000";
const customDomain = process.env.CUSTOM_DOMAIN?.trim();
const upstreamMcpUrl = process.env.UPSTREAM_MCP_URL?.trim() || "https://cxyonly.fans/mcp";
const upstreamTokenUrl = process.env.UPSTREAM_TOKEN_URL?.trim() || "https://cxyonly.fans/api/oauth/token";

export default defineConfig({
	worker: {
		name: workerName,
		compatibilityDate: "2026-10-19",
		...(customDomain ? { domains: [customDomain] } : {}),
		observability: {
			enabled: true,
			logs: {
				enabled: true,
				invocationLogs: true,
			},
		},
		entrypoint,
		env: {
			KV: bindings.kv({ id: kvNamespaceId }),
			PROXY_PASSCODE: bindings.secret(),
			UPSTREAM_MCP_URL: bindings.text(upstreamMcpUrl),
			UPSTREAM_TOKEN_URL: bindings.text(upstreamTokenUrl),
		},
	},
});
