import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { SourceRuntime } from "../../src/main/onlineComics/runtime";

const initCode = fs.readFileSync(
  path.resolve("vendor/venera/init.js"),
  "utf8",
);

const comicFixture = `
class FixtureComicSource extends ComicSource {
  name = "测试漫画源";
  key = "fixture_comic";
  version = "1.0.0";
  url = "https://comics.example/source.js";

  settings = {
    apiBase: {
      title: "API",
      type: "input",
      default: "https://comics.example",
    },
  };

  search = {
    load: async (keyword, _options, page) => {
      const res = await Network.get(this.loadSetting("apiBase") + "/search?q=" + keyword, {});
      const doc = new HtmlDocument(res.body);
      const titles = doc.querySelectorAll(".card h3").map((el) => el.text);
      doc.dispose();
      return {
        comics: titles.map((title, i) => new Comic({ id: String(i + 1), title, cover: "https://comics.example/c.jpg" })),
        maxPage: page,
      };
    },
  };

  comic = {
    loadInfo: async (id) => {
      this.saveData("visited", id);
      const res = await Network.fetchBytes("GET", "https://comics.example/bin", {});
      return {
        title: "Book " + id,
        saved: this.loadData("visited"),
        hash: Convert.hexEncode(Convert.sha256(res.body)),
        rawBytes: res.body,
        chapters: new Map([["c1", "第一章"], ["c2", "第二章"]]),
      };
    },
    loadEp: async () => ["https://comics.example/p1.jpg"],
  };
}
`;

describe("漫画源原生 Rust QuickJS 运行器", () => {
  it("加载 Venera 脚本、解析 HTML、支持二进制缓冲与 Map 往返，且无释放告警", async () => {
    const persisted: any[] = [];
    const runtime = new SourceRuntime(
      initCode,
      { data: {}, settings: {}, logged: true, cookies: [] },
      async (msg) => {
        if (msg.method === "persist") {
          persisted.push(structuredClone(msg.state));
          return null;
        }
        if (msg.method === "http" && msg.bytes) {
          return {
            status: 200,
            headers: {},
            body: Uint8Array.from([1, 2, 3, 254, 255]).buffer,
            cookies: [],
          };
        }
        if (msg.method === "http") {
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            body: `<div class="card"><h3>作品A</h3></div><div class="card"><h3>作品B</h3></div>`,
            cookies: [],
          };
        }
        return null;
      },
    );

    try {
      const meta = await runtime.open(comicFixture);
      expect(meta.key).toBe("fixture_comic");
      expect(meta.capabilities.search).toBe(true);

      const search = await runtime.call("search.load", ["test", [], 1]);
      expect(search.comics.map((c: any) => c.title)).toEqual(["作品A", "作品B"]);

      const info = await runtime.call("comic.loadInfo", ["42"]);
      expect(info.saved).toBe("42");
      expect(info.rawBytes).toBeInstanceOf(ArrayBuffer);
      expect(Array.from(new Uint8Array(info.rawBytes))).toEqual([
        1, 2, 3, 254, 255,
      ]);
      expect(info.chapters).toEqual({
        $map: [
          ["c1", "第一章"],
          ["c2", "第二章"],
        ],
      });
      expect(persisted.length).toBeGreaterThan(0);
    } finally {
      runtime.dispose();
      expect(runtime.disposalWarning).toBeUndefined();
    }
  });

  it("在原生 Rust 引擎中完成 modifyImage 漫画反混淆切图", async () => {
    const runtime = new SourceRuntime(
      initCode,
      { data: {}, settings: {}, logged: false, cookies: [] },
      vi.fn(async () => null),
    );
    try {
      await runtime.open(comicFixture);
      // Build a 4x2 PNG: row 0 red, row 1 green
      const raw = Buffer.alloc(4 * 2 * 4);
      for (let x = 0; x < 4; x++) {
        raw.set([255, 0, 0, 255], x * 4);
        raw.set([0, 255, 0, 255], (4 + x) * 4);
      }
      const inputPng = await sharp(raw, {
        raw: { width: 4, height: 2, channels: 4 },
      })
        .png()
        .toBuffer();

      const outPng = await runtime.modify(
        `function modifyImage(img) {
          const dst = Image.empty(img.width, img.height);
          dst.fillImageRangeAt(0, 0, img, 0, 1, img.width, 1);
          dst.fillImageRangeAt(0, 1, img, 0, 0, img.width, 1);
          return dst;
        }`,
        inputPng,
      );

      const decoded = await sharp(outPng)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(decoded.info.width).toBe(4);
      expect(decoded.info.height).toBe(2);
      expect(Array.from(decoded.data.subarray(0, 4))).toEqual([0, 255, 0, 255]);
      expect(Array.from(decoded.data.subarray(16, 20))).toEqual([
        255, 0, 0, 255,
      ]);
    } finally {
      runtime.dispose();
    }
  });
});
