import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

try {
	process.loadEnvFile?.(".env");
} catch {
	// .env is optional if environment variables are passed directly
}

const D1_DATABASE_ID = process.env.D1_DATABASE_ID?.trim() || "";
if (!D1_DATABASE_ID || D1_DATABASE_ID === "your_d1_database_uuid_here") {
	console.error("错误：未设置有效的 D1_DATABASE_ID。请先在 .env 中填入通过 `cf d1 create` 获取的数据库 UUID。");
	process.exit(1);
}

const schemaRaw = fs.readFileSync(path.resolve("schema.sql"), "utf8");
const statements = schemaRaw
	.split("\n")
	.filter((line) => !line.trim().startsWith("--"))
	.join("\n")
	.split(";")
	.map((s) => s.trim())
	.filter(Boolean)
	.map((sql) => ({ sql }));

const tmpBatchFile = path.join(os.tmpdir(), `cxy-d1-init-${process.pid}.json`);
fs.writeFileSync(tmpBatchFile, JSON.stringify(statements, null, 2), "utf8");

const cfEntry = path.resolve("node_modules", "cf", "dist", "index.mjs");
const envCopy = { ...process.env };
const existingNodeOpts = envCopy.NODE_OPTIONS ? `${envCopy.NODE_OPTIONS} ` : "";
if (!existingNodeOpts.includes("--dns-result-order=ipv4first")) {
	envCopy.NODE_OPTIONS = `${existingNodeOpts}--dns-result-order=ipv4first`;
}

try {
	let ok = false;
	for (let attempt = 1; attempt <= 3; attempt++) {
		const res = spawnSync(
			process.execPath,
			[cfEntry, "d1", "query", D1_DATABASE_ID, "--batch", `@${tmpBatchFile}`],
			{ stdio: "inherit", env: envCopy },
		);
		if (res.status === 0) {
			ok = true;
			break;
		}
		if (attempt < 3) {
			console.warn(`初始化 D1 表结构第 ${attempt} 次失败，2 秒后自动重试...`);
			await new Promise((r) => setTimeout(r, 2000));
		}
	}
	if (!ok) {
		process.exit(1);
	}
	console.log(`D1 数据库 (${D1_DATABASE_ID}) 表结构初始化完成。`);
} finally {
	fs.rmSync(tmpBatchFile, { force: true });
}
