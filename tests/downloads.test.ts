// The downloads capability's server half: the filename and size rules, the check route, and what a
// version serves. The save dialog itself is in tests/e2e/assets.test.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { checkDownload } from "../src/domain/downloads";
import type { RunningServer } from "../src/server";
import { startQuietServer } from "./support/servers";

describe("checkDownload", () => {
  test("every allowed extension is allowed, in any case", () => {
    for (const ext of ["gif", "png", "jpg", "jpeg", "webp", "mp4", "webm", "mov", "txt", "json", "md", "docx", "pptx", "epub", "csv", "ttf", "html", "svg", "pdf", "xlsx", "zip", "fig"]) {
      expect(checkDownload(`a.${ext}`, 10)).toMatchObject({ filename: `a.${ext}` });
      expect(checkDownload(`A.${ext.toUpperCase()}`, 10)).toMatchObject({ filename: `A.${ext.toUpperCase()}` });
    }
  });

  test("download refused for .exe, and for anything else off the list or with no extension", () => {
    for (const name of ["a.exe", "a.EXE", "a.msi", "a.sh", "a.js", "a.xml", "a.mp3", "a.bin", "a.csv.exe", "noextension", "a", "csv"]) {
      expect(checkDownload(name, 10)).toMatchObject({ code: "rejected_extension" });
    }
  });

  test("the final extension decides, after the path and trailing dots and spaces are gone", () => {
    for (const name of ["x.tar.sh", "a.txt.exe", "a.exe.", "a.exe ..", "a.exe  ", "dir/a.exe", "C:\\dir\\a.Exe", "..\\..\\evil.bat", "../../evil.sh", "a/b\\c.ps1", "a.ex\u200Be", "a.\u0000exe", "a.exe\n", "a.csv/b", "a.csv\\b"]) {
      expect(checkDownload(name, 10)).toMatchObject({ code: "rejected_extension" });
    }
    // trailing dots and spaces after an allowed extension do not hide it, and a refused name does not become allowed
    expect(checkDownload("a.csv.", 10)).toMatchObject({ filename: "a.csv" });
    expect(checkDownload("a.csv . ", 10)).toMatchObject({ filename: "a.csv" });
    expect(checkDownload("a.exe.txt", 10)).toMatchObject({ filename: "a.exe.txt" });
    expect(checkDownload("a.exe/b.txt", 10)).toMatchObject({ filename: "b.txt" });
  });

  test("the answer is the sanitized name", () => {
    expect(checkDownload("../../a/b\\report.csv", 10)).toMatchObject({ filename: "report.csv" });
    expect(checkDownload("  my   report .csv  . ", 10)).toMatchObject({ filename: "my report .csv" });
    expect(checkDownload("na\u200Bme\u202E.txt", 10)).toMatchObject({ filename: "name.txt" });
    expect(checkDownload("a\t\n b.txt", 10)).toMatchObject({ filename: "a b.txt" });
  });

  test("a name over 240 bytes is cut on a character boundary, keeping its extension", () => {
    const ascii = checkDownload(`${"x".repeat(300)}.CSV`, 10) as { filename: string };
    expect(new TextEncoder().encode(ascii.filename).length).toBe(240);
    expect(ascii.filename).toBe(`${"x".repeat(236)}.CSV`);
    const wide = checkDownload(`${"é".repeat(200)}.pdf`, 10) as { filename: string };
    expect(wide.filename).toBe(`${"é".repeat(118)}.pdf`); // 236 bytes + ".pdf"; a 119th é would be 242
    expect(new TextEncoder().encode(wide.filename).length).toBe(240);
    expect(checkDownload(`${"x".repeat(236)}.csv`, 10)).toMatchObject({ filename: `${"x".repeat(236)}.csv` }); // exactly 240 stays
    const emoji = checkDownload(`${"😀".repeat(100)}.png`, 10) as { filename: string };
    expect(emoji.filename).toBe(`${"😀".repeat(59)}.png`); // 236 bytes; a character is never split
  });

  test("the type comes from the extension alone", () => {
    const types: Record<string, string> = {
      "a.csv": "text/csv", "a.PNG": "image/png", "a.jpeg": "image/jpeg", "a.pdf": "application/pdf", "a.zip": "application/zip",
      "a.docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "a.xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "a.pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "a.epub": "application/epub+zip", "a.fig": "application/octet-stream", "a.mov": "video/quicktime", "a.html": "text/html",
    };
    for (const [name, type] of Object.entries(types)) expect(checkDownload(name, 10)).toEqual({ filename: name, type });
    // every allowed extension has one
    for (const ext of ["gif", "png", "jpg", "jpeg", "webp", "mp4", "webm", "mov", "txt", "json", "md", "docx", "pptx", "epub", "csv", "ttf", "html", "svg", "pdf", "xlsx", "zip", "fig"]) {
      expect((checkDownload(`a.${ext}`, 1) as { type: string }).type).toMatch(/^[a-z]+\/[a-z0-9.+-]+$/);
    }
  });

  test("a save has no size limit", () => {
    for (const size of [100 * 2 ** 20 + 1, 200 * 2 ** 20 + 1, 2 ** 40]) expect(checkDownload("a.zip", size)).toMatchObject({ filename: "a.zip" });
  });

  test("an empty or unusable name, or a size that is not a byte count, is bad_request", () => {
    for (const name of ["", "   ", ".", "..", "...", "a/", "a\\", "/", "\u200B", "x".repeat(513)]) {
      expect(checkDownload(name, 10)).toMatchObject({ code: "bad_request" });
    }
    expect(checkDownload("x".repeat(508) + ".csv", 10)).toMatchObject({ filename: expect.any(String) }); // 512 characters is the most
    for (const size of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(checkDownload("a.txt", size)).toMatchObject({ code: "bad_request" });
    }
    expect(checkDownload(5 as unknown as string, 10)).toMatchObject({ code: "bad_request" });
    expect(checkDownload("a.txt", "5" as unknown as number)).toMatchObject({ code: "bad_request" });
  });
});

describe("the check route", () => {
  let dir: string;
  let srv: RunningServer;
  let base: string;
  const gateway = (user: string): Record<string, string> => ({ "Folio-Gateway-Key": "gw-key", "Remote-User": user });
  const asJson = (headers: Record<string, string>) => ({ ...headers, "Content-Type": "application/json" });
  const bob = gateway("bob");

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-downloads-"));
    srv = startQuietServer(loadConfig({
      FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir, FOLIO_APP_PORT: "0", FOLIO_CONTENT_PORT: "0",
    }));
    base = `http://127.0.0.1:${srv.app.port}`;
  });
  afterAll(async () => {
    await srv.stop();
    await rm(dir, { recursive: true, force: true });
  });

  async function publishWith(capabilities?: unknown): Promise<string> {
    const form = new FormData();
    form.set("page", "<title>Saves</title>");
    if (capabilities !== undefined) form.set("capabilities", JSON.stringify(capabilities));
    const res = await fetch(`${base}/api/artifacts`, { method: "POST", headers: bob, body: form });
    return ((await res.json()) as { id: string }).id;
  }
  const check = (id: string, body: unknown, headers = bob, query = "") =>
    fetch(`${base}/api/artifacts/${id}/downloads/check${query}`, { method: "POST", headers: asJson(headers), body: JSON.stringify(body) });
  const errorOf = async (res: Response, status: number) => {
    expect(res.status).toBe(status);
    return ((await res.json()) as { error: { code: string; message: string } }).error;
  };

  test("answers the cleaned name, or the refusal under its own code", async () => {
    const id = await publishWith({ downloads: {} });
    const ok = await check(id, { filename: "../out/report.csv", size: 12 });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ filename: "report.csv", type: "text/csv" });
    expect((await errorOf(await check(id, { filename: "setup.EXE", size: 12 }), 400)).code).toBe("rejected_extension");
    expect((await errorOf(await check(id, { filename: "noext", size: 12 }), 400)).code).toBe("rejected_extension");
    expect(await (await check(id, { filename: "big.zip", size: 2 ** 31 })).json()).toEqual({ filename: "big.zip", type: "application/zip" }); // no size limit
    expect((await errorOf(await check(id, { filename: "", size: 12 }), 400)).code).toBe("bad_request");
    expect((await errorOf(await check(id, { filename: "a.txt" }), 400)).code).toBe("bad_request");
    expect((await errorOf(await check(id, [1]), 400)).code).toBe("bad_request");
  });

  test("a version that does not declare downloads, or a viewer who cannot open the artifact, gets no check", async () => {
    const plain = await publishWith({ db: {} });
    expect((await errorOf(await check(plain, { filename: "a.txt", size: 1 }), 400)).code).toBe("not_granted");
    const id = await publishWith({ downloads: true });
    expect((await check(id, { filename: "a.txt", size: 1 })).status).toBe(200);
    expect((await errorOf(await check(id, { filename: "a.txt", size: 1 }, gateway("mallory")), 404)).code).toBe("not_found");
    expect((await check(id, { filename: "a.txt", size: 1 }, bob, "?v=9")).status).toBe(404);
  });
});
