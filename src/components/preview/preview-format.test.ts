import { describe, expect, it } from "vitest";

import {
  fileExtension,
  formatBytes,
  formatDuration,
  parentFolder,
  parseMtllib,
  urlBase,
} from "./preview-format";

describe("preview-format", () => {
  it("reads the material libraries an OBJ names", () => {
    const obj = "# exported\r\nmtllib chest.mtl\r\no Chest\nv 0 0 0\n  mtllib  wood planks.mtl  \nmtllib chest.mtl\n";
    expect(parseMtllib(obj)).toEqual(["chest.mtl", "wood planks.mtl"]);
    expect(parseMtllib("v 0 0 0\n")).toEqual([]);
  });

  it("resolves a model's siblings next to it, whatever the query", () => {
    expect(urlBase("ht-preview://f/abc/chest.obj?v=12")).toBe("ht-preview://f/abc/");
    expect(urlBase("ht-preview://f/abc/models/chest.gltf")).toBe("ht-preview://f/abc/models/");
  });

  it("names files, folders and sizes", () => {
    expect(fileExtension("C:\\g\\tree.FBX")).toBe(".fbx");
    expect(fileExtension("/tmp/Makefile")).toBe("");
    expect(fileExtension("/tmp/.env")).toBe("");
    expect(parentFolder("C:\\g\\tree.fbx")).toBe("C:\\g");
    expect(parentFolder("/home/me/a.png")).toBe("/home/me");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1,5 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5 MB");
    expect(formatDuration(65)).toBe("1:05");
    expect(formatDuration(3725)).toBe("1:02:05");
  });
});
