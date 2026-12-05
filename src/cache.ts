/**
 * Lossless Cloudflare D1 (SQLite) cache for static published math data from `cxyonly.fans/mcp`:
 *  - `question_get` -> `questions` table (searchable metadata columns + lossless Gzipped MCP result)
 *  - `learning_question_image_read` -> `question_assets` table (immutable SHA-256 `asset://sha256/...` PNGs)
 *  - `question_search` -> `question_searches` table
 *  - `question_lists_list`, `question_list_directory_get`,
 *    `learning_knowledge_trees_list`, `learning_knowledge_tree_get`,
 *    `learning_knowledge_content_get` -> `static_catalog` table
 *
 * Dynamic user state (favorites, wrong questions, mastery, notes, practice events, review schedules)
 * is strictly bypassed and always forwarded live to upstream.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MAX_D1_GZ_BYTES = 900_000; // Safe margin under Cloudflare D1's 1 MB statement/row limit

export type CacheClassification =
	| { cacheable: false }
	| {
			cacheable: true;
			rpcId: string | number | null;
			kind: "question" | "asset" | "search" | "catalog";
			toolName: string;
			ttlMs: number;
			questionId?: number;
			assetRef?: string;
			cacheKey?: string;
			queryText?: string;
	  };

export interface CachedLookupResult {
	status: "hit" | "stale" | "miss";
	resultJson?: string;
}

let schemaEnsured = false;

async function ensureSchema(db: D1Database): Promise<void> {
	if (schemaEnsured) return;
	await db.batch([
		db.prepare(
			`CREATE TABLE IF NOT EXISTS questions (
				question_id INTEGER PRIMARY KEY,
				version_id INTEGER,
				source TEXT,
				question_type TEXT,
				category_id INTEGER,
				stem TEXT,
				has_assets INTEGER NOT NULL DEFAULT 0,
				asset_refs_json TEXT NOT NULL DEFAULT '[]',
				result_gz BLOB NOT NULL,
				raw_bytes INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`,
		),
		db.prepare(`CREATE INDEX IF NOT EXISTS idx_questions_source ON questions(source)`),
		db.prepare(
			`CREATE TABLE IF NOT EXISTS question_assets (
				question_id INTEGER NOT NULL,
				asset_ref TEXT NOT NULL,
				result_gz BLOB NOT NULL,
				raw_bytes INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (question_id, asset_ref)
			)`,
		),
		db.prepare(
			`CREATE TABLE IF NOT EXISTS question_searches (
				cache_key TEXT PRIMARY KEY,
				query_text TEXT NOT NULL,
				total_count INTEGER,
				result_gz BLOB NOT NULL,
				raw_bytes INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`,
		),
		db.prepare(
			`CREATE TABLE IF NOT EXISTS static_catalog (
				cache_key TEXT PRIMARY KEY,
				tool_name TEXT NOT NULL,
				result_gz BLOB NOT NULL,
				raw_bytes INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`,
		),
	]);
	schemaEnsured = true;
}

function canonicalizeValue(val: unknown): unknown {
	if (Array.isArray(val)) {
		return val.map(canonicalizeValue);
	}
	if (val !== null && typeof val === "object") {
		const rec = val as Record<string, unknown>;
		const sorted: Record<string, unknown> = {};
		for (const k of Object.keys(rec).sort()) {
			if (rec[k] !== undefined) {
				sorted[k] = canonicalizeValue(rec[k]);
			}
		}
		return sorted;
	}
	return val;
}

function canonicalJson(val: unknown): string {
	return JSON.stringify(canonicalizeValue(val ?? {}));
}

async function gzipCompress(text: string): Promise<ArrayBuffer> {
	const bytes = new TextEncoder().encode(text);
	const cs = new CompressionStream("gzip");
	const writer = cs.writable.getWriter();
	void writer.write(bytes);
	void writer.close();
	return new Response(cs.readable).arrayBuffer();
}

async function gzipDecompress(rawBlob: unknown): Promise<string> {
	let bytes: Uint8Array;
	if (rawBlob instanceof Uint8Array) {
		bytes = rawBlob;
	} else if (rawBlob instanceof ArrayBuffer) {
		bytes = new Uint8Array(rawBlob);
	} else if (Array.isArray(rawBlob)) {
		bytes = new Uint8Array(rawBlob as number[]);
	} else if (ArrayBuffer.isView(rawBlob)) {
		bytes = new Uint8Array(rawBlob.buffer, rawBlob.byteOffset, rawBlob.byteLength);
	} else {
		throw new Error("Unsupported D1 BLOB representation");
	}
	const ds = new DecompressionStream("gzip");
	const writer = ds.writable.getWriter();
	void writer.write(bytes as unknown as BufferSource);
	void writer.close();
	return new Response(ds.readable).text();
}

/**
 * Inspect an incoming HTTP POST `/mcp` JSON body and classify whether it is a
 * cacheable static `tools/call` invocation.
 */
export function classifyMcpRequest(bodyBytes: ArrayBuffer | null): CacheClassification {
	if (!bodyBytes || bodyBytes.byteLength === 0 || bodyBytes.byteLength > 256 * 1024) {
		return { cacheable: false };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(bodyBytes));
	} catch {
		return { cacheable: false };
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { cacheable: false };
	}

	const rpc = parsed as {
		jsonrpc?: unknown;
		id?: unknown;
		method?: unknown;
		params?: { name?: unknown; arguments?: unknown };
	};

	if (rpc.jsonrpc !== "2.0" || rpc.method !== "tools/call" || rpc.id === undefined) {
		return { cacheable: false };
	}

	const rpcId = typeof rpc.id === "string" || typeof rpc.id === "number" || rpc.id === null ? rpc.id : null;
	const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
	const rawArgs =
		rpc.params?.arguments && typeof rpc.params.arguments === "object" && !Array.isArray(rpc.params.arguments)
			? (rpc.params.arguments as Record<string, unknown>)
			: {};

	if (toolName === "question_get") {
		const qid = Number(rawArgs.question_id);
		if (!Number.isInteger(qid) || qid < 1) return { cacheable: false };
		return {
			cacheable: true,
			rpcId,
			kind: "question",
			toolName,
			ttlMs: 30 * DAY_MS,
			questionId: qid,
		};
	}

	if (toolName === "learning_question_image_read") {
		const qid = Number(rawArgs.question_id);
		const assetRef = typeof rawArgs.asset_ref === "string" ? rawArgs.asset_ref.trim() : "";
		if (!Number.isInteger(qid) || qid < 1 || !/^asset:\/\/sha256\/[a-f0-9]{64}$/.test(assetRef)) {
			return { cacheable: false };
		}
		return {
			cacheable: true,
			rpcId,
			kind: "asset",
			toolName,
			ttlMs: Number.MAX_SAFE_INTEGER, // Immutable SHA-256 content-addressed image
			questionId: qid,
			assetRef,
		};
	}

	if (toolName === "question_search") {
		const q = typeof rawArgs.q === "string" ? rawArgs.q.trim() : "";
		if (!q) return { cacheable: false };
		return {
			cacheable: true,
			rpcId,
			kind: "search",
			toolName,
			ttlMs: 7 * DAY_MS,
			cacheKey: canonicalJson({ ...rawArgs, q }),
			queryText: q,
		};
	}

	if (toolName === "question_lists_list" || toolName === "learning_knowledge_trees_list") {
		return {
			cacheable: true,
			rpcId,
			kind: "catalog",
			toolName,
			ttlMs: 6 * HOUR_MS,
			cacheKey: `${toolName}:{}`,
		};
	}

	if (toolName === "question_list_directory_get") {
		const hasPinnedRevision = typeof rawArgs.revision === "number" && Number.isInteger(rawArgs.revision);
		return {
			cacheable: true,
			rpcId,
			kind: "catalog",
			toolName,
			ttlMs: hasPinnedRevision ? 30 * DAY_MS : 24 * HOUR_MS,
			cacheKey: `${toolName}:${canonicalJson(rawArgs)}`,
		};
	}

	if (toolName === "learning_knowledge_tree_get" || toolName === "learning_knowledge_content_get") {
		return {
			cacheable: true,
			rpcId,
			kind: "catalog",
			toolName,
			ttlMs: 7 * DAY_MS,
			cacheKey: `${toolName}:${canonicalJson(rawArgs)}`,
		};
	}

	return { cacheable: false };
}

export async function lookupStaticCache(
	db: D1Database,
	spec: Extract<CacheClassification, { cacheable: true }>,
	now = Date.now(),
): Promise<CachedLookupResult> {
	try {
		await ensureSchema(db);

		let row: { result_gz: unknown; ts: number } | null = null;

		if (spec.kind === "question") {
			row = await db
				.prepare("SELECT result_gz, updated_at AS ts FROM questions WHERE question_id = ?")
				.bind(spec.questionId!)
				.first<{ result_gz: unknown; ts: number }>();
		} else if (spec.kind === "asset") {
			row = await db
				.prepare(
					"SELECT result_gz, created_at AS ts FROM question_assets WHERE question_id = ? AND asset_ref = ?",
				)
				.bind(spec.questionId!, spec.assetRef!)
				.first<{ result_gz: unknown; ts: number }>();
		} else if (spec.kind === "search") {
			row = await db
				.prepare("SELECT result_gz, updated_at AS ts FROM question_searches WHERE cache_key = ?")
				.bind(spec.cacheKey!)
				.first<{ result_gz: unknown; ts: number }>();
		} else if (spec.kind === "catalog") {
			row = await db
				.prepare("SELECT result_gz, updated_at AS ts FROM static_catalog WHERE cache_key = ?")
				.bind(spec.cacheKey!)
				.first<{ result_gz: unknown; ts: number }>();
		}

		if (!row || !row.result_gz) {
			return { status: "miss" };
		}

		const resultJson = await gzipDecompress(row.result_gz);
		const isFresh = spec.kind === "asset" || now - Number(row.ts) < spec.ttlMs;
		return {
			status: isFresh ? "hit" : "stale",
			resultJson,
		};
	} catch (err) {
		console.warn("D1 cache lookup error:", err instanceof Error ? err.message : String(err));
		return { status: "miss" };
	}
}

function extractPayloadData(mcpResult: Record<string, unknown>): Record<string, unknown> | null {
	if (mcpResult.structuredContent && typeof mcpResult.structuredContent === "object") {
		return mcpResult.structuredContent as Record<string, unknown>;
	}
	const contentArr = Array.isArray(mcpResult.content) ? mcpResult.content : [];
	const firstText = contentArr.find(
		(item): item is { type: string; text: string } =>
			typeof item === "object" &&
			item !== null &&
			(item as { type?: unknown }).type === "text" &&
			typeof (item as { text?: unknown }).text === "string",
	);
	if (!firstText) return null;
	try {
		const parsed = JSON.parse(firstText.text) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export async function storeStaticCache(
	db: D1Database,
	spec: Extract<CacheClassification, { cacheable: true }>,
	mcpResult: Record<string, unknown>,
	now = Date.now(),
): Promise<void> {
	try {
		await ensureSchema(db);

		const serializedResult = JSON.stringify(mcpResult);
		const rawBytes = new TextEncoder().encode(serializedResult).byteLength;
		const gzBuffer = await gzipCompress(serializedResult);
		if (gzBuffer.byteLength > MAX_D1_GZ_BYTES) {
			return;
		}

		if (spec.kind === "question") {
			const data = extractPayloadData(mcpResult);
			const doc =
				data?.document && typeof data.document === "object"
					? (data.document as Record<string, unknown>)
					: null;
			const versionId =
				typeof doc?.version_id === "number" && Number.isInteger(doc.version_id) ? doc.version_id : null;
			const source =
				typeof data?.source === "string"
					? data.source
					: typeof doc?.source === "string"
						? doc.source
						: null;
			const questionType =
				typeof data?.question_type === "string"
					? data.question_type
					: typeof doc?.question_type === "string"
						? doc.question_type
						: null;
			const categoryId =
				typeof data?.category_id === "number" && Number.isInteger(data.category_id)
					? data.category_id
					: null;
			const stem =
				typeof data?.stem === "string"
					? data.stem
					: typeof doc?.stem_md === "string"
						? doc.stem_md
						: null;
			const assetRefs = Array.isArray(doc?.asset_refs)
				? (doc.asset_refs as unknown[]).filter((x): x is string => typeof x === "string")
				: [];

			await db
				.prepare(
					`INSERT INTO questions (
						question_id, version_id, source, question_type, category_id,
						stem, has_assets, asset_refs_json, result_gz, raw_bytes, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(question_id) DO UPDATE SET
						version_id = excluded.version_id,
						source = excluded.source,
						question_type = excluded.question_type,
						category_id = excluded.category_id,
						stem = excluded.stem,
						has_assets = excluded.has_assets,
						asset_refs_json = excluded.asset_refs_json,
						result_gz = excluded.result_gz,
						raw_bytes = excluded.raw_bytes,
						updated_at = excluded.updated_at`,
				)
				.bind(
					spec.questionId!,
					versionId,
					source,
					questionType,
					categoryId,
					stem,
					assetRefs.length > 0 ? 1 : 0,
					JSON.stringify(assetRefs),
					gzBuffer,
					rawBytes,
					now,
				)
				.run();
			return;
		}

		if (spec.kind === "asset") {
			await db
				.prepare(
					`INSERT INTO question_assets (question_id, asset_ref, result_gz, raw_bytes, created_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(question_id, asset_ref) DO UPDATE SET
						result_gz = excluded.result_gz,
						raw_bytes = excluded.raw_bytes,
						created_at = excluded.created_at`,
				)
				.bind(spec.questionId!, spec.assetRef!, gzBuffer, rawBytes, now)
				.run();
			return;
		}

		if (spec.kind === "search") {
			const data = extractPayloadData(mcpResult);
			const totalCount =
				typeof data?.total === "number" && Number.isInteger(data.total) ? data.total : null;
			await db
				.prepare(
					`INSERT INTO question_searches (cache_key, query_text, total_count, result_gz, raw_bytes, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(cache_key) DO UPDATE SET
						total_count = excluded.total_count,
						result_gz = excluded.result_gz,
						raw_bytes = excluded.raw_bytes,
						updated_at = excluded.updated_at`,
				)
				.bind(spec.cacheKey!, spec.queryText!, totalCount, gzBuffer, rawBytes, now)
				.run();
			return;
		}

		if (spec.kind === "catalog") {
			await db
				.prepare(
					`INSERT INTO static_catalog (cache_key, tool_name, result_gz, raw_bytes, updated_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(cache_key) DO UPDATE SET
						result_gz = excluded.result_gz,
						raw_bytes = excluded.raw_bytes,
						updated_at = excluded.updated_at`,
				)
				.bind(spec.cacheKey!, spec.toolName, gzBuffer, rawBytes, now)
				.run();
		}
	} catch (err) {
		console.warn("D1 cache store error:", err instanceof Error ? err.message : String(err));
	}
}

export function buildCachedJsonRpcBody(rpcId: string | number | null, resultJson: string): string {
	return `{"jsonrpc":"2.0","id":${JSON.stringify(rpcId)},"result":${resultJson}}`;
}

export async function getStaticCacheStats(db: D1Database): Promise<{
	questions: { count: number; raw_bytes: number; gz_bytes: number };
	question_assets: { count: number; raw_bytes: number; gz_bytes: number };
	question_searches: { count: number; raw_bytes: number; gz_bytes: number };
	static_catalog: { count: number; raw_bytes: number; gz_bytes: number };
}> {
	await ensureSchema(db);
	const [qRow, aRow, sRow, cRow] = await db.batch<{
		cnt: number;
		raw_sum: number;
		gz_sum: number;
	}>([
		db.prepare(
			"SELECT COUNT(*) AS cnt, COALESCE(SUM(raw_bytes),0) AS raw_sum, COALESCE(SUM(LENGTH(result_gz)),0) AS gz_sum FROM questions",
		),
		db.prepare(
			"SELECT COUNT(*) AS cnt, COALESCE(SUM(raw_bytes),0) AS raw_sum, COALESCE(SUM(LENGTH(result_gz)),0) AS gz_sum FROM question_assets",
		),
		db.prepare(
			"SELECT COUNT(*) AS cnt, COALESCE(SUM(raw_bytes),0) AS raw_sum, COALESCE(SUM(LENGTH(result_gz)),0) AS gz_sum FROM question_searches",
		),
		db.prepare(
			"SELECT COUNT(*) AS cnt, COALESCE(SUM(raw_bytes),0) AS raw_sum, COALESCE(SUM(LENGTH(result_gz)),0) AS gz_sum FROM static_catalog",
		),
	]);

	const mapStat = (r?: D1Result<{ cnt: number; raw_sum: number; gz_sum: number }>) => {
		const first = r?.results?.[0];
		return {
			count: Number(first?.cnt ?? 0),
			raw_bytes: Number(first?.raw_sum ?? 0),
			gz_bytes: Number(first?.gz_sum ?? 0),
		};
	};

	return {
		questions: mapStat(qRow),
		question_assets: mapStat(aRow),
		question_searches: mapStat(sRow),
		static_catalog: mapStat(cRow),
	};
}
