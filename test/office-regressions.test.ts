import assert from "node:assert/strict";
import { it } from "node:test";
import { extractDocumentText } from "../src/extract.ts";
import { buildZip } from "./helpers.ts";

it("reads the current DOCX text and field results without deleted runs or field instructions", async () => {
  const docx = buildZip([{
    name: "word/document.xml",
    data: `<w:document xmlns:w="w"><w:body>
      <w:p>
        <w:r><w:t xml:space="preserve">Total </w:t></w:r>
        <w:del><w:r><w:delText>100</w:delText></w:r></w:del>
        <w:ins><w:r><w:t>200</w:t></w:r></w:ins>
      </w:p>
      <w:p><w:moveFrom><w:r><w:t>Old</w:t></w:r></w:moveFrom><w:moveTo><w:r><w:t>New</w:t></w:r></w:moveTo></w:p>
      <w:tbl><w:tr><w:tc><w:p>
        <w:r><w:instrText> DATE </w:instrText></w:r>
        <w:r><w:delInstrText> TIME </w:delInstrText></w:r>
        <w:r><w:t>2026-12-31</w:t></w:r>
      </w:p></w:tc></w:tr></w:tbl>
    </w:body></w:document>`,
  }]);
  const result = await extractDocumentText(docx, { name: "edits.docx", maxChars: 1000 });
  assert.equal(result.text, "Total 200\nNew\n2026-12-31");
  assert.equal(result.truncated, false);
});

function deck(firstTarget = "slides/slide3.xml") {
  return buildZip([
    {
      name: "ppt/presentation.xml",
      data: `<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>
        <p:sldId id="260" r:id="rB"/><p:sldId id="259" r:id="rA"/>
      </p:sldIdLst></p:presentation>`,
    },
    {
      name: "ppt/_rels/presentation.xml.rels",
      data: `<Relationships>
        <Relationship Id="rA" Target="/ppt/slides/slide1.xml"/>
        <Relationship Id="rB" Target="${firstTarget}"/>
      </Relationships>`,
    },
    ...["Last", "Unreferenced", "Åpning"].map((title, i) => ({
      name: `ppt/slides/slide${i + 1}.xml`,
      data: `<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:sld>`,
    })),
  ]);
}

it("uses PPTX presentation relationships for slide order, count and selection", async () => {
  const pptx = deck();
  const opts = { name: "deck.pptx", maxChars: 1000 };
  const full = await extractDocumentText(pptx, opts);
  assert.equal(full.text, "--- Slide 1 ---\nÅpning\n\n--- Slide 2 ---\nLast");
  assert.equal(full.totalPages, 2);
  assert.equal(full.truncated, false);
  const last = await extractDocumentText(pptx, { ...opts, startPage: 2 });
  assert.equal(last.text, "--- Slide 2 ---\nLast");
  assert.equal(last.endPage, 2);
  assert.equal(last.truncated, true);

  const missing = await extractDocumentText(deck("slides/missing.xml"), opts);
  assert.equal(missing.text, last.text);
  assert.equal(missing.totalPages, 2);
  assert.equal(missing.truncated, true);
});

it("reports the last PPTX slide actually included when clipping at a boundary or within a slide", async () => {
  const pptx = deck();
  const first = "--- Slide 1 ---\nÅpning";
  for (const extra of [0, 1, 2]) {
    const result = await extractDocumentText(pptx, { name: "deck.pptx", maxChars: Buffer.byteLength(first) + extra });
    assert.equal(result.text, first);
    assert.equal(result.endPage, 1);
    assert.equal(result.truncated, true);
  }
  const prefix = first + "\n\n--- Slide 2 ---\nLa";
  const partial = await extractDocumentText(pptx, { name: "deck.pptx", maxChars: Buffer.byteLength(prefix) });
  assert.equal(partial.text, prefix);
  assert.equal(partial.endPage, 2);
  assert.equal(partial.truncated, true);
});

function spreadsheet(rows: string, maxChars = 1000) {
  const ods = buildZip([{
    name: "content.xml",
    data: `<office:document-content xmlns:office="o" xmlns:table="t" xmlns:text="x">
      <office:body><office:spreadsheet><table:table>${rows}</table:table></office:spreadsheet></office:body>
    </office:document-content>`,
  }]);
  return extractDocumentText(ods, { name: "data.ods", maxChars });
}

it("expands ODS repeats and uses value attributes only when displayed text is absent", async () => {
  const result = await spreadsheet(`<table:table-row table:number-rows-repeated="2">
    <table:table-cell table:number-columns-repeated="2"/>
    <table:table-cell office:value="0" table:number-columns-repeated="2"/>
    <table:table-cell office:value="1.5"><text:p>1,50</text:p></table:table-cell>
    <table:covered-table-cell/>
    <table:table-cell office:date-value="2026-12-31"/>
    <table:table-cell office:time-value="PT9H"/>
    <table:table-cell office:boolean-value="false"/>
    <table:table-cell office:string-value="A &amp; B"/>
    <table:table-cell table:number-columns-repeated="16375"/>
  </table:table-row>`);
  const row = "\t\t0\t0\t1,50\t\t2026-12-31\tPT9H\tfalse\tA & B";
  assert.equal(result.text, row + "\n" + row);
  assert.equal(result.truncated, false);
});

it("limits ODS expansion and reports omitted cells and clipped repeated rows", async () => {
  const columns = await spreadsheet(`<table:table-row>
    <table:table-cell office:value="1" table:number-columns-repeated="1000000000"/>
  </table:table-row>`, 10_000);
  assert.equal(columns.text.split("\t").length, 1024);
  assert.equal(columns.truncated, true);
  const rows = await spreadsheet(`<table:table-row table:number-rows-repeated="1000000000">
    <table:table-cell office:string-value="År"/>
  </table:table-row>`, 6);
  assert.equal(rows.text, "År\nÅ");
  assert.equal(rows.truncated, true);
});

it("shows uncached XLSX formulas and preserves cached zero and boolean results", async () => {
  const xlsx = buildZip([{
    name: "xl/worksheets/sheet1.xml",
    data: `<worksheet><sheetData><row>
      <c r="A1"><f>SUM(A2:A4)</f></c>
      <c r="B1" t="b"><f>A1&gt;0</f><v/></c>
      <c r="C1"><f>A1-1</f><v>0</v></c>
      <c r="D1" t="b"><f>B1</f><v>0</v></c>
    </row></sheetData></worksheet>`,
  }]);
  const result = await extractDocumentText(xlsx, { name: "values.xlsx", maxChars: 1000 });
  assert.equal(result.text, "--- Sheet: Sheet1 ---\n=SUM(A2:A4)\t=A1>0\t0\tFALSE");
  assert.equal(result.truncated, false);
});
