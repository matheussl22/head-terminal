import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseRange, PreviewService } from "./preview-service";

const headers = (values: Record<string, string> = {}) => ({
  get: (name: string) => values[name.toLowerCase()] ?? null,
});

describe("parseRange", () => {
  it("reads the forms browsers send", () => {
    expect(parseRange("bytes=0-99", 1_000)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=500-", 1_000)).toEqual({ start: 500, end: 999 });
    expect(parseRange("bytes=-100", 1_000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=0-5000", 1_000)).toEqual({ start: 0, end: 999 });
    expect(parseRange("bytes=2000-", 1_000)).toBeNull();
    expect(parseRange(null, 1_000)).toBeNull();
    expect(parseRange("items=0-1", 1_000)).toBeNull();
  });
});

describe("PreviewService", () => {
  let root: string;
  let folder: string;
  let service: PreviewService;
  let shots: number[];

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "preview-"));
    folder = path.join(root, "modelos");
    await mkdir(folder);
    await writeFile(path.join(folder, "cubo.obj"), "mtllib cubo.mtl\nv 0 0 0\n");
    await writeFile(path.join(folder, "cubo.mtl"), "newmtl a\n");
    await writeFile(path.join(folder, "pagina.html"), "<script>alert(1)</script>");
    await writeFile(path.join(root, "segredo.txt"), "não");
    shots = [];
    service = new PreviewService({
      userDataPath: path.join(root, "userData"),
      capturePage: async (id) => {
        shots.push(id);
        return id === 7 ? Buffer.alloc(2_048, 1) : null;
      },
      openExternal: async () => undefined,
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("grants a file and serves it and its siblings, never outside the folder", async () => {
    const grant = await service.grantFile(path.join(folder, "cubo.obj"));
    expect(grant).toMatchObject({ kind: "model", name: "cubo.obj", bytes: 24 });
    expect(grant.url).toMatch(/^ht-preview:\/\/f\/[a-f0-9]{32}\/cubo\.obj$/u);

    const whole = await service.handle({ url: grant.url, headers: headers() });
    expect(whole.status).toBe(200);
    expect(await whole.text()).toContain("mtllib");
    expect(whole.headers.get("access-control-allow-origin")).toBe("*");

    // The model's material, next to it, resolves with the same token.
    const sibling = await service.handle({ url: grant.url.replace("cubo.obj", "cubo.mtl"), headers: headers() });
    expect(await sibling.text()).toBe("newmtl a\n");

    // Up and out of the granted folder: refused however it is spelled.
    const escape = await service.handle({ url: grant.url.replace("cubo.obj", "..%2Fsegredo.txt"), headers: headers() });
    expect(escape.status).toBe(403);
    const unknown = await service.handle({ url: "ht-preview://f/0123456789abcdef0123456789abcdef/x.png", headers: headers() });
    expect(unknown.status).toBe(404);

    // A web page in a granted folder is text, never a page of the app's origin.
    const page = await service.handle({ url: grant.url.replace("cubo.obj", "pagina.html"), headers: headers() });
    expect(page.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });

  it("answers a range request with the slice (so a video can seek)", async () => {
    const grant = await service.grantFile(path.join(folder, "cubo.obj"));
    const response = await service.handle({ url: grant.url, headers: headers({ range: "bytes=0-5" }) });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 0-5/24");
    expect(await response.text()).toBe("mtllib");
  });

  it("refuses to grant what is not a file", async () => {
    await expect(service.grantFile(path.join(folder, "nada.png"))).rejects.toThrow(/não encontrado/u);
    await expect(service.grantFile(folder)).rejects.toThrow(/não encontrado/u);
  });

  it("captures the tab a bot asks for, waiting for it to show up", async () => {
    const sleep = async () => {
      service.reportWebviews([
        { webContentsId: 3, url: "https://exemplo.com/", title: "Outra", active: true },
        { webContentsId: 7, url: "http://127.0.0.1:5173/", title: "Jogo", active: false },
      ]);
    };
    const shot = await service.captureFor("5173", 0, 2_000, sleep);
    expect(shot).toMatchObject({ url: "http://127.0.0.1:5173/", title: "Jogo" });
    expect(shots).toEqual([7]);
    expect((await readFile(shot!.path)).length).toBe(2_048);
    expect(shot!.path.startsWith(service.capturesDir)).toBe(true);
  });

  it("says when there is nothing to capture", async () => {
    let clock = 0;
    const timed = new PreviewService({
      userDataPath: root,
      capturePage: async () => null,
      openExternal: async () => undefined,
      now: () => clock,
    });
    expect(await timed.captureFor(undefined, 0, 1_000, async () => {
      clock += 600;
    })).toBeNull();
    timed.reportWebviews([{ webContentsId: 9, url: "https://a/", title: "A", active: true }]);
    await expect(timed.capture(9)).rejects.toThrow(/não é um navegador/u);
  });

  it("only opens http(s) outside the app", async () => {
    await expect(service.openExternal("file:///C:/Windows")).rejects.toThrow(/http/u);
    await expect(service.openExternal("javascript:alert(1)")).rejects.toThrow();
  });
});
