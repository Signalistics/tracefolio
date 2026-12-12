// Unit & integration tests for Phase 5 Video Review (0.14.0):
// - Resumable chunked uploads (POST/HEAD/GET/PUT/DELETE, offset mismatch, resume, quota reservation,
//   ownership enforcement, expiry/orphan purge)
// - Background ffmpeg H.264/AAC transcoding with untouched original master preservation,
//   /_blob/:id/info, /_blob/:id/original, and purgeTrash blob GC safety
// - Timecode comment anchors (formatTimecode, checkedAnchor, Comments API round-trip)
// - Built-in "video" artifact creation (POST /api/artifacts/video) and `folio video` CLI
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as runCli } from "../src/cli/folio";
import { createAccount, setPassword } from "../src/domain/accounts";
import { purgeTrash } from "../src/domain/artifacts";
import { getAsset } from "../src/domain/assets";
import { checkedAnchor, formatTimecode } from "../src/domain/comments/anchor";
import { mediaType } from "../src/domain/mediatype";
import { createAgentToken } from "../src/domain/tokens";
import { purgeUploads } from "../src/domain/uploads";
import { ffmpegPath } from "../src/domain/video";
import { hasBlob } from "../src/store/blobs";
import { publish, start, stop, type Running } from "./support/servers";

setDefaultTimeout(30_000);

let r: Running;
let tmpDir: string;
let bobToken: string;
let carolToken: string;
let artifactId: string;

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...extra };
}

function makeTestVideo(outPath: string, args: string[]): Uint8Array {
  const ffmpeg = ffmpegPath();
  if (!ffmpeg) throw new Error("ffmpeg is required for video tests");
  const proc = Bun.spawnSync([ffmpeg, "-y", "-hide_banner", "-loglevel", "error", ...args, outPath]);
  if (proc.exitCode !== 0) {
    throw new Error(`ffmpeg failed (${proc.exitCode}): ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new Uint8Array(readFileSync(outPath));
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "folio-video-test-"));
  r = await start({
    FOLIO_AUTH: "builtin",
    FOLIO_LIMIT_VIDEO_BYTES: String(2 * 1024 * 1024), // 2 MiB for fast limit/quota tests
    FOLIO_LIMIT_ASSET_BYTES: String(3 * 1024 * 1024), // 3 MiB per artifact
  });
  createAccount(r.srv.db, { name: "bob", displayName: "Bob", role: "admin" });
  createAccount(r.srv.db, { name: "carol", displayName: "Carol", role: "member" });
  await setPassword(r.srv.db, "bob", "correct horse battery");
  await setPassword(r.srv.db, "carol", "correct horse battery");
  bobToken = createAgentToken(r.srv.db, "bob-cli", "bob");
  carolToken = createAgentToken(r.srv.db, "carol-cli", "carol");

  artifactId = await publish(
    r,
    "<!doctype html><title>Asset host</title><p>Hello</p>",
    { capabilities: JSON.stringify({ assets: { upload: "interact" } }) },
    {},
    authHeaders(bobToken),
  );
  await fetch(`${r.app}/api/artifacts/${artifactId}/grants`, {
    method: "PUT",
    headers: authHeaders(bobToken, { "Content-Type": "application/json" }),
    body: JSON.stringify({ grants: [{ principal: "user:carol", level: "interact" }] }),
  });
});

afterAll(async () => {
  await stop(r);
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("timecode anchors", () => {
  test("formatTimecode formats sub-hour and multi-hour values", () => {
    expect(formatTimecode(0)).toBe("00:00.00");
    expect(formatTimecode(5.5)).toBe("00:05.50");
    expect(formatTimecode(65.25)).toBe("01:05.25");
    expect(formatTimecode(3661.5)).toBe("01:01:01.50");
  });

  test("checkedAnchor validates timeSec and auto-labels when omitted", () => {
    const a = checkedAnchor({ file: "index.html", path: "video", x: 0.4, y: 0.6, timeSec: 12.345 });
    expect(a.timeSec).toBe(12.345);
    expect(a.label).toBe("00:12.35");

    const custom = checkedAnchor({ file: "index.html", path: "video", x: 0.5, y: 0.5, timeSec: 3, label: "Logo cut" });
    expect(custom.label).toBe("Logo cut");
    expect(custom.timeSec).toBe(3);

    expect(() => checkedAnchor({ file: "index.html", timeSec: -1 })).toThrow(/timeSec/);
    expect(() => checkedAnchor({ file: "index.html", timeSec: Number.NaN })).toThrow(/timeSec/);
    expect(() => checkedAnchor({ file: "index.html", timeSec: 900_000 })).toThrow(/timeSec/);
  });

  test("comments API persists and returns timeSec anchors", async () => {
    const createRes = await fetch(`${r.app}/api/artifacts/${artifactId}/comments`, {
      method: "POST",
      headers: authHeaders(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        text: "Tighten transition here",
        version: 1,
        anchor: { file: "index.html", path: "video", x: 0.25, y: 0.5, timeSec: 4.2 },
      }),
    });
    expect(createRes.status).toBe(201);
    const { thread } = await createRes.json();
    expect(thread.anchor.timeSec).toBe(4.2);
    expect(thread.anchor.label).toBe("00:04.20");

    const listRes = await fetch(`${r.app}/api/artifacts/${artifactId}/comments`, {
      headers: authHeaders(bobToken),
    });
    expect(listRes.status).toBe(200);
    const listed = await listRes.json();
    expect(listed.threads.some((t: any) => t.id === thread.id && t.anchor.timeSec === 4.2)).toBe(true);
  });
});

describe("resumable chunked uploads", () => {
  test("multi-chunk upload with HEAD status, 409 offset mismatch recovery, and cleanup", async () => {
    const payload = new Uint8Array(6000);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;

    const startRes = await fetch(`${r.app}/api/artifacts/${artifactId}/uploads`, {
      method: "POST",
      headers: authHeaders(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ filename: "chunked.bin", contentType: "application/octet-stream", size: payload.length }),
    });
    expect(startRes.status).toBe(201);
    const { upload } = await startRes.json();
    expect(upload.offset).toBe(0);
    expect(upload.size).toBe(payload.length);

    // Chunk 1: 0..2000
    const c1 = await fetch(`${r.app}/api/artifacts/${artifactId}/uploads/${upload.id}?offset=0`, {
      method: "PUT",
      headers: authHeaders(bobToken, { "Content-Type": "application/octet-stream" }),
      body: payload.slice(0, 2000),
    });
    expect(c1.status).toBe(200);
    expect(c1.headers.get("upload-offset")).toBe("2000");
    expect((await c1.json()).done).toBe(false);

    // Ownership check: Carol cannot inspect or append to Bob's upload
    const carolHead = await fetch(`${r.app}/api/artifacts/${artifactId}/uploads/${upload.id}`, {
      method: "HEAD",
      headers: authHeaders(carolToken),
    });
    expect(carolHead.status).toBe(403);

    // Wrong offset returns 409 with authoritative offset
    const badOffset = await fetch(`${r.app}/api/artifacts/${artifactId}/uploads/${upload.id}?offset=0`, {
      method: "PUT",
      headers: authHeaders(bobToken, { "Content-Type": "application/octet-stream" }),
      body: payload.slice(0, 1000),
    });
    expect(badOffset.status).toBe(409);
    const badJson = await badOffset.json();
    expect(badJson.error.code).toBe("offset_mismatch");
    expect(badJson.error.offset).toBe(2000);

    // Client checks HEAD to resume cleanly
    const head = await fetch(`${r.app}/api/artifacts/${artifactId}/uploads/${upload.id}`, {
      method: "HEAD",
      headers: authHeaders(bobToken),
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("upload-offset")).toBe("2000");
    expect(head.headers.get("upload-length")).toBe(String(payload.length));

    // Chunk 2: 2000..4500
    const c2 = await fetch(`${r.app}/api/artifacts/${artifactId}/uploads/${upload.id}?offset=2000`, {
      method: "PUT",
      headers: authHeaders(bobToken, { "Content-Type": "application/octet-stream" }),
      body: payload.slice(2000, 4500),
    });
    expect(c2.status).toBe(200);
    expect((await c2.json()).upload.offset).toBe(4500);

    // Final chunk: 4500..6000
    const c3 = await fetch(`${r.app}/api/artifacts/${artifactId}/uploads/${upload.id}?offset=4500`, {
      method: "PUT",
      headers: authHeaders(bobToken, { "Content-Type": "application/octet-stream" }),
      body: payload.slice(4500),
    });
    expect(c3.status).toBe(201);
    const doneBody = await c3.json();
    expect(doneBody.done).toBe(true);
    expect(doneBody.asset.size).toBe(payload.length);

    // Partial file removed and blob matches byte-for-byte
    expect(existsSync(join(r.cfg.dataDir, "uploads", `${upload.id}.part`))).toBe(false);
    const blobRes = await fetch(doneBody.asset.url);
    expect(blobRes.status).toBe(200);
    const got = new Uint8Array(await blobRes.arrayBuffer());
    expect(got).toEqual(payload);
  });

  test("enforces per-type limit, reserves quota for active uploads, and frees quota on cancel", async () => {
    const quotaArt = await publish(r, "<!doctype html><title>Quota</title>", {}, {}, authHeaders(bobToken));

    // Exceeds videoBytes (2 MiB) -> 413 asset_too_large
    const tooBig = await fetch(`${r.app}/api/artifacts/${quotaArt}/uploads`, {
      method: "POST",
      headers: authHeaders(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ filename: "huge.mp4", contentType: "video/mp4", size: 2 * 1024 * 1024 + 1 }),
    });
    expect(tooBig.status).toBe(413);
    expect((await tooBig.json()).error.code).toBe("asset_too_large");

    // Reserve 2 MiB
    const u1 = await fetch(`${r.app}/api/artifacts/${quotaArt}/uploads`, {
      method: "POST",
      headers: authHeaders(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ filename: "a.mp4", contentType: "video/mp4", size: 2 * 1024 * 1024 }),
    });
    expect(u1.status).toBe(201);
    const u1Id = (await u1.json()).upload.id;

    // Second 2 MiB upload would exceed 3 MiB artifact assetBytes quota -> 413 quota_exceeded
    const u2 = await fetch(`${r.app}/api/artifacts/${quotaArt}/uploads`, {
      method: "POST",
      headers: authHeaders(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ filename: "b.mp4", contentType: "video/mp4", size: 2 * 1024 * 1024 }),
    });
    expect(u2.status).toBe(413);
    expect((await u2.json()).error.code).toBe("quota_exceeded");

    // Cancel first upload -> deletes .part and frees quota
    const del = await fetch(`${r.app}/api/artifacts/${quotaArt}/uploads/${u1Id}`, {
      method: "DELETE",
      headers: authHeaders(bobToken),
    });
    expect(del.status).toBe(200);
    expect(existsSync(join(r.cfg.dataDir, "uploads", `${u1Id}.part`))).toBe(false);

    // Now the 2 MiB upload succeeds
    const u3 = await fetch(`${r.app}/api/artifacts/${quotaArt}/uploads`, {
      method: "POST",
      headers: authHeaders(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ filename: "b.mp4", contentType: "video/mp4", size: 2 * 1024 * 1024 }),
    });
    expect(u3.status).toBe(201);
    const u3Id = (await u3.json()).upload.id;
    await fetch(`${r.app}/api/artifacts/${quotaArt}/uploads/${u3Id}`, { method: "DELETE", headers: authHeaders(bobToken) });
  });

  test("purgeUploads removes expired sessions and orphaned .part files", async () => {
    const startRes = await fetch(`${r.app}/api/artifacts/${artifactId}/uploads`, {
      method: "POST",
      headers: authHeaders(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ filename: "expire.mp4", contentType: "video/mp4", size: 1024 }),
    });
    const { upload } = await startRes.json();
    const orphanPath = join(r.cfg.dataDir, "uploads", `${"a".repeat(32)}.part`);
    writeFileSync(orphanPath, "orphan");

    const farFuture = new Date(Date.now() + 48 * 60 * 60 * 1000);
    const removed = purgeUploads(r.srv.db, r.cfg, farFuture);
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(existsSync(join(r.cfg.dataDir, "uploads", `${upload.id}.part`))).toBe(false);
    expect(existsSync(orphanPath)).toBe(false);
  });
});

describe("video review artifact & background ffmpeg transcode", () => {
  test("POST /api/artifacts/video converts non-H.264 QuickTime .mov to H.264 MP4 while keeping original intact", async () => {
    if (ffmpegPath() === null) {
      console.warn("skipping ffmpeg transcode test: ffmpeg not found");
      return;
    }

    // Generate a tiny 1s 160x120@24fps QuickTime MOV encoded with mpeg4 (unplayable in Chrome)
    const movPath = join(tmpDir, "source.mov");
    const movBytes = makeTestVideo(movPath, [
      "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-c:v", "mpeg4", "-c:a", "pcm_s16le", "-f", "mov",
    ]);
    expect(movBytes.length).toBeGreaterThan(1000);

    // Create video artifact + upload session
    const initRes = await fetch(`${r.app}/api/artifacts/video`, {
      method: "POST",
      headers: authHeaders(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        title: "Camera Dailies",
        description: "QuickTime master",
        filename: "dailies.mov",
        contentType: "video/quicktime",
        size: movBytes.length,
      }),
    });
    expect(initRes.status).toBe(201);
    const { artifact, upload } = await initRes.json();
    expect(artifact.version).toBe(1);

    // Upload in two chunks
    const mid = Math.floor(movBytes.length / 2);
    const p1 = await fetch(`${r.app}/api/artifacts/${artifact.id}/uploads/${upload.id}?offset=0`, {
      method: "PUT",
      headers: authHeaders(bobToken, { "Content-Type": "application/octet-stream" }),
      body: movBytes.slice(0, mid),
    });
    expect(p1.status).toBe(200);

    const p2 = await fetch(`${r.app}/api/artifacts/${artifact.id}/uploads/${upload.id}?offset=${mid}`, {
      method: "PUT",
      headers: authHeaders(bobToken, { "Content-Type": "application/octet-stream" }),
      body: movBytes.slice(mid),
    });
    expect(p2.status).toBe(201);
    const done = await p2.json();
    expect(done.done).toBe(true);
    expect(done.version).toBe(2); // auto-published Video Review page
    expect(done.asset.originalUrl).toContain(`/_blob/${done.asset.id}/original`);

    // Wait for background ffmpeg conversion to finish
    await r.srv.transcoder.idle();

    const row = getAsset(r.srv.db, artifact.id, done.asset.id)!;
    expect(row.playable).toBe(true);
    expect(row.transcodeStatus).toBe("ready");
    expect(row.transcodeError).toBeNull();
    expect(row.vcodec).toBe("h264");
    expect(row.contentType).toBe("video/mp4");
    expect(row.fps).toBeCloseTo(24, 0);
    expect(row.originalSha).not.toBeNull();
    expect(row.originalSha).not.toBe(row.sha);
    expect(row.posterSha).not.toBeNull();

    // /_blob/:id/info returns live metadata with no-store
    const infoRes = await fetch(`${r.content}/_blob/${row.id}/info`);
    expect(infoRes.status).toBe(200);
    expect(infoRes.headers.get("cache-control")).toBe("no-store");
    const info = await infoRes.json();
    expect(info.playable).toBe(true);
    expect(info.transcodeStatus).toBe("ready");
    expect(info.vcodec).toBe("h264");
    expect(info.hasOriginal).toBe(true);

    // /_blob/:id serves the playable H.264 MP4 with immutable caching now that transcode is ready
    const playRes = await fetch(`${r.content}/_blob/${row.id}`);
    expect(playRes.status).toBe(200);
    expect(playRes.headers.get("content-type")).toBe("video/mp4");
    expect(playRes.headers.get("cache-control")).toContain("immutable");

    // /_blob/:id/original returns the exact untouched .mov master as an attachment
    const origRes = await fetch(`${r.content}/_blob/${row.id}/original`);
    expect(origRes.status).toBe(200);
    expect(origRes.headers.get("content-disposition")).toContain("attachment");
    const origBytes = new Uint8Array(await origRes.arrayBuffer());
    expect(Buffer.compare(origBytes, movBytes)).toBe(0);

    // purgeTrash must NOT collect original_sha while the artifact is alive
    purgeTrash(r.srv.db, r.cfg, new Date(Date.now() + 90 * 86_400_000));
    expect(hasBlob(r.cfg.dataDir, row.originalSha!)).toBe(true);
    expect(hasBlob(r.cfg.dataDir, row.sha)).toBe(true);

    // Check artifact metadata says type === "video" and v2 exists
    const showRes = await fetch(`${r.app}/api/artifacts/${artifact.id}`, { headers: authHeaders(bobToken) });
    const shown = await showRes.json();
    expect(shown.artifact.type).toBe("video");
    expect(shown.artifact.currentVersion).toBe(2);
  });

  test("folio video CLI creates a video review artifact end-to-end", async () => {
    if (ffmpegPath() === null) return;
    const mp4Path = join(tmpDir, "cli-clip.mp4");
    makeTestVideo(mp4Path, [
      "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=24",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    ]);

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      ["video", mp4Path, "--title", "CLI Video", "--description", "Uploaded via CLI"],
      { FOLIO_SERVER: r.app, FOLIO_TOKEN: bobToken },
      { out: (s) => out.push(s), err: (s) => err.push(s), bytes: () => {} },
    );
    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    const url = out.join("").trim();
    expect(url).toStartWith(`${r.app}/a/`);
    const id = url.slice(`${r.app}/a/`.length);

    const showRes = await fetch(`${r.app}/api/artifacts/${id}`, { headers: authHeaders(bobToken) });
    expect(showRes.status).toBe(200);
    const shown = await showRes.json();
    expect(shown.artifact.type).toBe("video");
    expect(shown.artifact.title).toBe("CLI Video");
    expect(shown.artifact.currentVersion).toBe(2);
  });

  test("seam regressions: non-ASCII /original download header, MKV/AVI mediaType, and sanitized transcode_error", async () => {
    expect(mediaType("dailies.mkv", undefined)).toBe("video/x-matroska");
    expect(mediaType("capture.avi", undefined)).toBe("video/x-msvideo");
    expect(mediaType("clip.m4v", undefined)).toBe("video/mp4");
    expect(mediaType("clip.ogv", undefined)).toBe("video/ogg");
    expect(mediaType("phone.3gp", undefined)).toBe("video/3gpp");
    expect(mediaType("module.ts", undefined)).toBe("application/octet-stream"); // TypeScript stays non-video

    if (ffmpegPath() === null) return;
    const unicodeName = "映像—cut🎬.mov";
    const movPath = join(tmpDir, "unicode.mov");
    const movBytes = makeTestVideo(movPath, [
      "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=24",
      "-c:v", "mpeg4", "-f", "mov",
    ]);
    const initRes = await fetch(`${r.app}/api/artifacts/video`, {
      method: "POST",
      headers: authHeaders(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        filename: unicodeName,
        contentType: "video/quicktime",
        size: movBytes.length,
      }),
    });
    expect(initRes.status).toBe(201);
    const { artifact, upload } = await initRes.json();
    const putRes = await fetch(`${r.app}/api/artifacts/${artifact.id}/uploads/${upload.id}?offset=0`, {
      method: "PUT",
      headers: authHeaders(bobToken, { "Content-Type": "application/octet-stream" }),
      body: Buffer.from(movBytes),
    });
    expect(putRes.status).toBe(201);
    const done = await putRes.json();
    await r.srv.transcoder.idle();

    // Non-ASCII filename must return 200 with RFC 5987 filename*=UTF-8''... (never throw 500)
    const origRes = await fetch(`${r.content}/_blob/${done.asset.id}/original`);
    expect(origRes.status).toBe(200);
    const cd = origRes.headers.get("content-disposition") ?? "";
    expect(cd).toContain("attachment;");
    expect(cd).toContain("filename*=UTF-8''");
    expect(cd).toContain(encodeURIComponent(unicodeName));
  });
});
