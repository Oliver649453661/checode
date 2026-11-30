import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { killProcessTreeSync, spawnCli } from "@cheche/shared/SpawnCli";
import type { LifecycleRuntime, SetupFs, SpawnInput, SpawnResult } from "./Types.ts";

/** Injectable fs surface (read-mostly; writes go under the data root). */
export function createNodeFs(): SetupFs {
	return {
		isFile: (path) => {
			try {
				return fs.statSync(path).isFile();
			} catch {
				return false;
			}
		},
		readDir: (path) => {
			try {
				return fs.readdirSync(path);
			} catch {
				return [];
			}
		},
		readTextFile: (path) => {
			try {
				return fs.readFileSync(path, "utf8");
			} catch {
				return undefined;
			}
		},
		mkdir: (path) => fs.mkdirSync(path, { recursive: true }),
		writeFile: (path, data) => fs.writeFileSync(path, data),
		appendFile: (path, data) => fs.appendFileSync(path, data),
		writeStream: (path) => {
			const stream = fs.createWriteStream(path, { highWaterMark: 4 * 1024 * 1024 });
			let failure: Error | undefined;
			stream.on("error", (error) => {
				failure = error;
			});
			return {
				write: (chunk) =>
					new Promise<void>((resolve, reject) => {
						if (failure !== undefined) {
							reject(failure);
							return;
						}
						if (stream.write(chunk)) resolve();
						else stream.once("drain", () => resolve());
					}),
			end: () =>
					new Promise<void>((resolve, reject) => {
						stream.end(() => {
							if (failure !== undefined) reject(failure);
							else resolve();
						});
					}),
			};
		},
		fileSize: (path) => {
			try {
				return fs.statSync(path).size;
			} catch {
				return undefined;
			}
		},
		remove: (path) => fs.rmSync(path, { recursive: true, force: true }),
	};
}

const OUTPUT_CAP = 1024 * 1024;

function nodeSpawnAdapter(input: SpawnInput): Promise<SpawnResult> {
	return new Promise((resolve) => {
		const child = spawnCli(input.command, input.args, {
			env: input.env,
			cwd: input.cwd,
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let timedOut = false;
		const timer =
			input.timeoutMs === undefined
				? undefined
				: setTimeout(() => {
						timedOut = true;
						killProcessTreeSync(child.pid);
					}, input.timeoutMs);
		let stdout = "";
		let stderr = "";
		const cap = (current: string, chunk: string) =>
			current.length < OUTPUT_CAP ? current + chunk : current;
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout = cap(stdout, chunk);
			input.onStdout?.(chunk);
		});
		child.stderr?.on("data", (chunk: string) => {
			stderr = cap(stderr, chunk);
			input.onStderr?.(chunk);
		});
		child.on("error", () => {
			if (timer !== undefined) clearTimeout(timer);
			resolve({ exitCode: null, timedOut, stdout, stderr });
		});
		child.on("close", (code) => {
			if (timer !== undefined) clearTimeout(timer);
			resolve({ exitCode: code, timedOut, stdout, stderr });
		});
	});
}

export function createNodeRuntime(): LifecycleRuntime {
	return {
		fs: createNodeFs(),
		fetch,
		spawn: nodeSpawnAdapter,
		hashFile: (path, algorithm) =>
			new Promise((resolve, reject) => {
				const hash = crypto.createHash(algorithm);
				const stream = fs.createReadStream(path);
				stream.on("data", (chunk) => hash.update(chunk));
				stream.on("error", reject);
				stream.on("end", () => resolve(hash.digest("hex")));
			}),
	};
}
