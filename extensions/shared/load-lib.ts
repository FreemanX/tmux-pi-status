/**
 * Import a module from an extension's lib/ directory so that /reload picks up edits.
 *
 * pi's extension loader serves the CACHED module after /reload: a static import,
 * and also a `?reload=<ts>` query on the file URL. So the lib/ modules are copied
 * into a temp dir named by the hash of their contents: changed source = new path =
 * fresh modules, and modules that import each other reload
 * together. Verified in an interactive pi across repeated /reloads.
 *
 * The hash dirs live under a per-user root (mode 0700) in the system temp dir. The
 * hash is predictable from the package contents, so the root must be owned by this
 * user and closed to others before anything under it is imported; otherwise the
 * extension stays inert (as it does where process.getuid does not exist).
 *
 * Known limits: one small temp dir per distinct lib version, never cleaned up; an
 * edit to THIS file still needs a pi restart (it is itself loaded by pi's loader).
 */

import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function privateRoot(): string {
	const uid = process.getuid?.();
	// Without a uid the owner cannot be checked: refuse instead of using a shared root.
	if (uid === undefined) {
		throw new Error("process.getuid is not available: cannot check that the temp root is private to this user");
	}
	const root = join(tmpdir(), `pi-ext-lib-${uid}`);
	try {
		mkdirSync(root, { mode: 0o700 });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
	}
	const st = lstatSync(root);
	if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) {
		throw new Error(`${root} is not a directory private to this user`);
	}
	return root;
}

export function loadLib<T>(libDir: string, file: string): Promise<T | null> {
	try {
		const modules = readdirSync(libDir)
			.filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"))
			.sort();
		const hash = createHash("sha1");
		const contents = new Map<string, Buffer>();
		for (const f of modules) {
			const data = readFileSync(join(libDir, f));
			contents.set(f, data);
			hash.update(f).update(data);
		}
		const dir = join(privateRoot(), hash.digest("hex").slice(0, 12));
		// A crash can leave a truncated file in the final dir, so check contents
		// (not only existence) before importing anything from it.
		const matches = (target: string, f: string): boolean => {
			try {
				return readFileSync(target).equals(contents.get(f)!);
			} catch {
				return false;
			}
		};
		if (modules.some((f) => !matches(join(dir, f), f))) {
			// Copy into a scratch dir, then rename: concurrent sessions never see a half copy.
			const scratch = mkdtempSync(`${dir}-tmp-`);
			for (const f of modules) copyFileSync(join(libDir, f), join(scratch, f));
			try {
				renameSync(scratch, dir);
			} catch {
				// Another session won the race or an incomplete dir remained: fill in
				// missing or mismatched files from this scratch copy (same content hash),
				// each through a temp dir + rename so a crash never leaves a truncated
				// module that would be imported just because it exists.
				try {
					for (const f of modules) {
						const target = join(dir, f);
						if (matches(target, f)) continue;
						const tmpDir = mkdtempSync(join(dir, ".fill-"));
						try {
							copyFileSync(join(libDir, f), join(tmpDir, f));
							renameSync(join(tmpDir, f), target);
						} finally {
							rmSync(tmpDir, { recursive: true, force: true });
						}
					}
				} finally {
					rmSync(scratch, { recursive: true, force: true });
				}
			}
		}
		return import(pathToFileURL(join(dir, file)).href).catch((err: unknown) => {
			console.error(`[load-lib] ${file} failed to load, extension inert:`, err);
			return null;
		});
	} catch (err) {
		console.error(`[load-lib] cannot stage ${libDir}:`, err);
		return Promise.resolve(null);
	}
}
