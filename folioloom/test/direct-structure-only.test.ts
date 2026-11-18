import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxAssistantMessage, type Context } from "@earendil-works/pi-ai";
import { writeStoredZip } from "../src/export/stored-zip.js";
import { readZipArchive } from "../src/export/zip-archive.js";
import { importSource } from "../src/source/source-importer.js";
import { stripEpubStructuralMarkers } from "../src/source/epub-structure.js";
import { runBook } from "../src/fullbook/book-runner.js";
import { LosslessBookStore } from "../src/storage/lossless-book-store.js";
import { auditLosslessBookExport, losslessBookLineage, losslessBookTranslations, writeLosslessBookArtifacts } from "../src/report.js";
import { writeLosslessBookEpub } from "../src/export/epub-writer.js";
import { writeTranslatedEpubTemplate } from "../src/export/epub-template-writer.js";
import { verifyExport } from "../src/export/export-verifier.js";

for (const withProse of [true, false]) {
  test(`direct EPUB layout preservation needs ${withProse ? "only the prose call" : "no model call"} and survives strict export`, async t => {
    const root = mkdtempSync(join(tmpdir(), "folioloom-layout-only-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const source = join(root, "source.epub");
    const layout = '<html xmlns="http://www.w3.org/1999/xhtml"><body><div>\n  <img src="cover.png"/>\n    <span></span>\n  <img src="cover.png"/>\n</div></body></html>';
    writeStoredZip(source, [
      { name: "mimetype", data: "application/epub+zip" },
      { name: "META-INF/container.xml", data: '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>' },
      { name: "content.opf", data: `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">fixture</dc:identifier><dc:title>Layout</dc:title><dc:language>en</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="layout" href="layout.xhtml" media-type="application/xhtml+xml"/><item id="image" href="cover.png" media-type="image/png"/>${withProse ? '<item id="body" href="body.xhtml" media-type="application/xhtml+xml"/>' : ""}</manifest><spine><itemref idref="layout"/>${withProse ? '<itemref idref="body"/>' : ""}</spine></package>` },
      { name: "nav.xhtml", data: `<html xmlns="http://www.w3.org/1999/xhtml"><body><nav><ol><li><a href="layout.xhtml">Layout</a></li>${withProse ? '<li><a href="body.xhtml">Body</a></li>' : ""}</ol></nav></body></html>` },
      { name: "layout.xhtml", data: layout },
      { name: "cover.png", data: Buffer.from([137, 80, 78, 71]) },
      ...(withProse ? [{ name: "body.xhtml", data: '<html xmlns="http://www.w3.org/1999/xhtml"><body><p><em>Mira</em> waited.</p></body></html>' }] : []),
    ]);
    const imported = await importSource({ sourcePath: source, projectDirectory: join(root, "project"), sourceLanguage: "en" });
    const faux = fauxProvider(); let calls = 0;
    faux.setResponses([(context: Context) => {
      calls++;
      const m = context.messages.findLast(m => m.role === "user")!;
      const p = JSON.parse(typeof m.content === "string" ? m.content : m.content.filter(c => c.type === "text").map(c => c.text).join(""));
      assert.ok(p.paragraphs.every(([, text]: [string, string]) => stripEpubStructuralMarkers(text).trim().length > 0), "structure-only paragraphs must not be generated");
      return fauxAssistantMessage(JSON.stringify({ paragraphs: p.paragraphs.map(([id, text]: [string, string]) => [id, text.replace("Mira", "米拉").replace(" waited.", "等候着。")]), names: [], nameUses: [] }));
    }]);
    const options = { workflow: "direct" as const, manifestPath: imported.manifestPath, storePath: join(root, "book.db"), runMeta: { runId: "layout", protocolVersion: "test" }, model: faux.getModel(), streamFn: faux.provider.streamSimple.bind(faux.provider), maxConcurrency: 1, maxAttempts: 1 };
    const result = await runBook(options); assert.equal(result.outcome, "completed");
    assert.equal(calls, withProse ? 1 : 0);
    const db = LosslessBookStore.openReadOnly(options.storePath);
    try {
      assert.equal(auditLosslessBookExport(db, "layout").audit.strictExportable, true);
      const text = losslessBookTranslations(db, "layout").map(t => t.text).join("\n\n");
      assert.match(text, /⟦E0\.0\.0⟧/u);
      const artifacts = writeLosslessBookArtifacts(db, "layout", join(root, "export"), { deliveryMode: "strict" });
      const epub = await writeLosslessBookEpub(db, "layout", join(root, "export/book.epub"), { title: "Layout", language: "zh-CN", sourceManifestPath: imported.manifestPath, deliveryMode: "strict" });
      const verification = verifyExport({ ...artifacts, epub }, db, "layout", "strict");
      assert.equal(verification.ok, true, JSON.stringify(verification));
      const entries = await readZipArchive(readFileSync(epub));
      assert.equal(entries.find(e => e.name === "layout.xhtml")!.data.toString("utf8"), layout);
      assert.deepEqual(entries.find(e => e.name === "cover.png")!.data, Buffer.from([137, 80, 78, 71]));
      for (const ordinal of withProse ? [0, 1] : [0]) {
        const changed = losslessBookTranslations(db, "layout").map(t => ({ ...t,
          text: t.text.replace(new RegExp(`(⟦E${ordinal}\\.\\d+\\.\\d+⟧)[^⟦]*(⟦/E${ordinal}\\.\\d+\\.\\d+⟧)`, "gu"), "$1 $2"),
        }));
        await assert.rejects(() => writeTranslatedEpubTemplate({ sourceManifestPath: imported.manifestPath,
          translations: changed, lineage: losslessBookLineage(db, "layout"), outputPath: join(root, `invalid-${ordinal}.epub`) }), /EPUB_STRUCTURAL_SLOT_MISMATCH/u);
      }
    } finally { db.close(); }
    await runBook(options); assert.equal(calls, withProse ? 1 : 0);
  });
}
