import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, rename, unlink, lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const MAX_BYTES = 2 * 1024 * 1024 * 1024;
const JOB = /^[a-f0-9]{64}\.json$/;
export function archiveJob(event, now = Date.now()) {
    if (!event || !/^[1-9]\d{0,15}$/.test(event.userId) || !Number.isSafeInteger(Number(event.userId))) throw Error("invalid-owner");
    const path = event.relativePath;
    if (typeof path !== "string" || path.length > 2048 || /[\\\x00-\x1f\x7f]/.test(path)
        || path.split("/").some(p => !p || p === "." || p === ".." || Buffer.byteLength(p) > 255)) throw Error("invalid-path");
    const identity = {};
    for (const name of ["dev", "ino", "size", "mtimeNs", "ctimeNs"]) {
        const value = event.identity?.[name];
        if (typeof value !== "string" || !/^\d{1,30}$/.test(value)) throw Error("invalid-identity");
        identity[name] = value;
    }
    if (BigInt(identity.size) < 1n || BigInt(identity.size) > BigInt(MAX_BYTES)) throw Error("file-size-limit");
    const ownerKey = createHash("sha256").update(event.userId).digest("hex").slice(0, 24);
    const id = createHash("sha256").update(JSON.stringify([ownerKey, path, identity])).digest("hex");
    return { schema: 1, id, ownerKey, relativePath: path, identity, queuedAt: now, attempts: 0, nextAttemptAt: 0 };
}

/** Only metadata enters the main process queue. All operations below are async and bounded. */
export function createArtifactOutbox({ directory, maxMemory = 64, maxJobs = 10000, onStatus = () => {} }) {
    if (!isAbsolute(directory) || !Number.isSafeInteger(maxMemory) || maxMemory < 1 || maxMemory > 256
        || !Number.isSafeInteger(maxJobs) || maxJobs < 1 || maxJobs > 10000) throw Error("invalid-outbox-config");
    const waiting = [];
    const counts = { enqueued: 0, persisted: 0, duplicate: 0, memoryFull: 0, diskQueueFull: 0, sizeSkipped: 0, failed: 0 };
    let draining;
    let lastReport = 0;
    function report() {
        if (Date.now() - lastReport < 60000) return;
        lastReport = Date.now();
        try { onStatus({ ...counts, pendingMemory: waiting.length }); } catch {}
    }
    async function persist(job) {
        const root = await lstat(directory);
        if (!root.isDirectory() || root.isSymbolicLink() || (process.platform !== "win32" && root.mode & 0o077)) throw Error("unsafe-outbox-root");
        const names = await readdir(directory);
        const targetName = job.id + ".json";
        if (names.includes(targetName)) { counts.duplicate++; return; }
        if (names.filter(n => JOB.test(n)).length >= maxJobs) { counts.diskQueueFull++; return; }
        const temporary = join(directory, ".pending-" + randomUUID());
        let file;
        try {
            file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            await file.writeFile(JSON.stringify(job) + "\n");
            await file.sync(); await file.close(); file = undefined;
            await rename(temporary, join(directory, targetName));
            if (process.platform !== "win32") { const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); try { await dir.sync(); } finally { await dir.close(); } }
            counts.persisted++;
        } finally { await file?.close().catch(() => {}); await unlink(temporary).catch(() => {}); }
    }
    async function drain() {
        while (waiting.length) {
            const job = waiting.shift();
            try { await persist(job); } catch { counts.failed++; }
            report();
        }
    }
    function enqueue(event) {
        if (waiting.length >= maxMemory) { counts.memoryFull++; report(); return false; }
        let job;
        try { job = archiveJob(event); }
        catch (error) { if (error.message === "file-size-limit") counts.sizeSkipped++; else counts.failed++; report(); return false; }
        waiting.push(job); counts.enqueued++;
        if (!draining) draining = Promise.resolve().then(drain).finally(() => { draining = undefined; });
        return true;
    }
    return { enqueue, async flush() { await draining; }, stats: () => ({ ...counts, pendingMemory: waiting.length }) };
}
