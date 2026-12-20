import * as esbuild from "esbuild";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const outfile = path.join(os.tmpdir(), "acode-liveshare-selfcheck.mjs");

await esbuild.build({
	entryPoints: ["tests/selfcheck.ts"],
	bundle: true,
	platform: "node",
	format: "esm",
	target: ["node22"],
	banner: {
		js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
	},
	outfile,
});

const result = spawnSync(process.execPath, [outfile], { stdio: "inherit" });

try {
	fs.unlinkSync(outfile);
} catch {
	// ignore
}

process.exit(result.status ?? 1);
