import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getDocumentProxy } from "unpdf";
import { detectDocumentFormat, extractDocumentText, readZipEntries } from "../src/extract.ts";
import { buildMinimalPdf, buildJapanesePdf, buildZip } from "./helpers.ts";

describe("document text extraction", () => {
  it("detects supported document formats", () => {
    assert.equal(detectDocumentFormat("report.pdf"), "pdf");
    assert.equal(detectDocumentFormat("notes.docx"), "docx");
    assert.equal(detectDocumentFormat("budget.xlsx"), "xlsx");
    assert.equal(detectDocumentFormat("deck.pptx"), "pptx");
    assert.equal(detectDocumentFormat("letter.odt"), "odt");
    assert.equal(detectDocumentFormat("plain.txt", "text/plain"), undefined);
  });

  it("extracts text and supports page pagination from PDF", async () => {
    const pdf = buildMinimalPdf(["Hello Jottacloud Page One", "Invoice Total 4200 NOK"]);
    const all = await extractDocumentText(pdf, { name: "invoice.pdf", maxChars: 10_000 });
    assert.equal(all.format, "pdf");
    assert.equal(all.totalPages, 2);
    assert.equal(all.truncated, false);
    assert.ok(all.text.includes("Hello Jottacloud Page One"));
    assert.ok(all.text.includes("Invoice Total 4200 NOK"));

    const page2 = await extractDocumentText(pdf, {
      name: "invoice.pdf",
      maxChars: 10_000,
      startPage: 2,
      endPage: 2,
    });
    assert.equal(page2.startPage, 2);
    assert.equal(page2.endPage, 2);
    assert.equal(page2.truncated, true);
    assert.ok(!page2.text.includes("Page One"));
    assert.ok(page2.text.includes("4200 NOK"));
  });

  it("releases the PDF loading task on each complete or truncated read", async (t) => {
    const bytes = buildMinimalPdf(["release me"]);
    const sample = await getDocumentProxy(new Uint8Array(bytes));
    const prototype = Object.getPrototypeOf(sample.loadingTask);
    await sample.loadingTask.destroy();
    const destroy = t.mock.method(prototype, "destroy");
    for (const maxChars of [500, 4, 500]) {
      await extractDocumentText(bytes, { name: "test.pdf", maxChars });
    }
    assert.equal(destroy.mock.callCount(), 3);
    for (const call of destroy.mock.calls) assert.equal(call.this.destroyed, true);
  });

  it("decodes Japanese character maps offline and stops at UTF-8 byte boundaries", async () => {
    const bytes = buildJapanesePdf();
    const full = await extractDocumentText(bytes, { name: "sample.pdf", maxChars: 1024 });
    assert.match(full.text, /日本語/);
    const cap = Buffer.byteLength(full.text) - 1;
    const part = await extractDocumentText(bytes, { name: "sample.pdf", maxChars: cap });
    assert.ok(part.truncated);
    assert.ok(Buffer.byteLength(part.text) <= cap);
    assert.match(part.text, /日本$/);
  });

  it("does not split amounts across adjacent text runs", async () => {
    const bytes = buildMinimalPdf([""], {
      font: "/Subtype /Type1 /BaseFont /Helvetica",
      operators: "(12) Tj /F1 10 Tf (34) Tj",
    });
    const doc = await extractDocumentText(bytes, { name: "invoice.pdf", maxChars: 1024 });
    assert.match(doc.text, /1234/);
  });

  it("extracts paragraphs and tables from DOCX (deflated ZIP)", async () => {
    const docx = buildZip([
      {
        name: "word/document.xml",
        deflate: true,
        data: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Project Summary</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Price</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  </w:body>
</w:document>`,
      },
    ]);
    const res = await extractDocumentText(docx, { name: "summary.docx", maxChars: 10_000 });
    assert.equal(res.format, "docx");
    assert.ok(res.text.includes("Project Summary"));
    assert.ok(res.text.includes("Item\tPrice"));
  });

  it("extracts XLSX sheets with sharedStrings, sparse columns, and sheet filter", async () => {
    const xlsx = buildZip([
      {
        name: "xl/workbook.xml",
        deflate: true,
        data: `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" r:id="rId1"/><sheet name="Details" r:id="rId2"/></sheets></workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
      },
      {
        name: "xl/sharedStrings.xml",
        data: `<sst><si><t>Category</t></si><si><t>Cloud</t></si></sst>`,
      },
      {
        name: "xl/worksheets/sheet1.xml",
        data: `<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>Cost</t></is></c></row><row><c r="A2" t="s"><v>1</v></c><c r="C2"><v>99</v></c></row></sheetData></worksheet>`,
      },
      {
        name: "xl/worksheets/sheet2.xml",
        data: `<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>SecondSheet</t></is></c></row></sheetData></worksheet>`,
      },
    ]);

    const full = await extractDocumentText(xlsx, { name: "budget.xlsx", maxChars: 10_000 });
    assert.deepEqual(full.sheets, ["Summary", "Details"]);
    assert.ok(full.text.includes("Category\t\tCost"));
    assert.ok(full.text.includes("Cloud\t\t99"));
    assert.ok(full.text.includes("SecondSheet"));

    const onlyDetails = await extractDocumentText(xlsx, { name: "budget.xlsx", maxChars: 10_000, sheet: "Details" });
    assert.equal(onlyDetails.truncated, true);
    assert.ok(!onlyDetails.text.includes("Category"));
    assert.ok(onlyDetails.text.includes("SecondSheet"));
  });

  it("extracts PPTX slides with pagination and ODT content", async () => {
    const pptx = buildZip([
      { name: "ppt/slides/slide1.xml", data: `<p:sld xmlns:a="a"><a:p><a:r><a:t>Intro Slide</a:t></a:r></a:p></p:sld>` },
      { name: "ppt/slides/slide2.xml", data: `<p:sld xmlns:a="a"><a:p><a:r><a:t>Roadmap Slide</a:t></a:r></a:p></p:sld>` },
    ]);
    const slides = await extractDocumentText(pptx, { name: "talk.pptx", maxChars: 10_000, startPage: 2, endPage: 2 });
    assert.equal(slides.totalPages, 2);
    assert.ok(slides.text.includes("Roadmap Slide"));
    assert.ok(!slides.text.includes("Intro Slide"));

    const odt = buildZip([
      { name: "content.xml", data: `<office:document-content xmlns:text="t"><text:p>Hei fra ODT</text:p></office:document-content>` },
    ]);
    const odtRes = await extractDocumentText(odt, { name: "brev.odt", maxChars: 10_000 });
    assert.ok(odtRes.text.includes("Hei fra ODT"));
  });

  it("ignores traversal entries in ZIP archives, rejects invalid/DOCTYPE/ZIP64 archives, and caps extreme XLSX columns", async () => {
    const zip = buildZip([
      { name: "../escape.xml", data: "evil" },
      { name: "safe.xml", data: "ok" },
    ]);
    const entries = readZipEntries(zip);
    assert.equal(entries.has("../escape.xml"), false);
    assert.equal(entries.get("safe.xml")?.().toString("utf8"), "ok");
    assert.throws(() => readZipEntries(Buffer.from("not a zip")), /missing ZIP/);

    // DOCTYPE rejection in untrusted XML
    const xxeDocx = buildZip([
      { name: "word/document.xml", data: `<!DOCTYPE foo [<!ENTITY x "boom">]><w:document>&x;</w:document>` },
    ]);
    await assert.rejects(() => extractDocumentText(xxeDocx, { name: "bad.docx", maxChars: 1000 }), /DOCTYPE/);

    // Huge sparse column ref in XLSX must not OOM; numeric entities + leading zeros + boolean strings preserved
    const wildXlsx = buildZip([
      { name: "xl/sharedStrings.xml", data: `<sst><si><t>00123 &#39;true&#x27;</t></si><si><t>true</t></si></sst>` },
      {
        name: "xl/worksheets/sheet1.xml",
        data: `<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="ZZZZZZZ1" t="inlineStr"><is><t>far</t></is></c></row></sheetData></worksheet>`,
      },
    ]);
    const res = await extractDocumentText(wildXlsx, { name: "wild.xlsx", maxChars: 10_000 });
    assert.equal(res.truncated, true);
    assert.ok(res.text.includes("00123 'true'"));
    assert.ok(res.text.includes("\ttrue"));
  });
});
