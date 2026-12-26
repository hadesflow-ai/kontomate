/** Bank files that aren't plain CSV: Excel in its shapes, XML, and texts in old code pages. Run: npm run test:ui-lib spreadsheet */
import { deflateRawSync } from "node:zlib";
import { asImportable, decode } from "@/lib/spreadsheet";
import { activate, check, done } from "./setup";

await activate("bg");
const utf8 = (s: string) => new TextEncoder().encode(s);
/** Text in windows-1251, or with `more` for other code pages: the letters the tests use. */
const bytes = (s: string, more: Record<string, number> = {}) => Uint8Array.from([...s].map((c) => {
  const n = c.charCodeAt(0);
  return n < 128 ? n : more[c] ?? (n >= 0x410 && n <= 0x44f ? n - 0x410 + 0xc0 : 63);
}));
const read = async (name: string, data: Uint8Array) => {
  try { const f = await asImportable(new File([data as BlobPart], name)); return { csv: await f.text(), type: f.type }; } catch (e) { return { csv: `ERROR ${(e as Error).message}`, type: "" }; }
};
const is = async (what: string, name: string, data: Uint8Array, csv: string) => { const r = await read(name, data); check(what, r.csv === csv, r.csv); };

// --- a small .xlsx: ZIP entries packed or stored --------------------------------------------------------------------
function zip(files: Record<string, string>, pack = true): Uint8Array {
  const local: Uint8Array[] = [], central: Uint8Array[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = pack ? new Uint8Array(deflateRawSync(utf8(text))) : utf8(text), n = utf8(name), method = pack ? 8 : 0;
    const head = (sig: number, extra: number, fill: (v: DataView, shift: number) => void) => {
      const b = new Uint8Array((extra ? 46 : 30) + n.length), v = new DataView(b.buffer), shift = extra ? 2 : 0;
      v.setUint32(0, sig, true); v.setUint16(8 + shift, method, true); v.setUint32(18 + shift, data.length, true); v.setUint32(22 + shift, utf8(text).length, true); v.setUint16(26 + shift, n.length, true);
      fill(v, shift); b.set(n, extra ? 46 : 30);
      return b;
    };
    const l = head(0x04034b50, 0, () => undefined);
    central.push(head(0x02014b50, 1, (v) => v.setUint32(42, at, true)));
    local.push(l, data); at += l.length + data.length;
  }
  const end = new Uint8Array(22), v = new DataView(end.buffer), size = central.reduce((s, c) => s + c.length, 0);
  v.setUint32(0, 0x06054b50, true); v.setUint16(8, central.length, true); v.setUint16(10, central.length, true); v.setUint32(12, size, true); v.setUint32(16, at, true);
  return Uint8Array.from([...local, ...central, end].flatMap((x) => [...x]));
}
type Cell = string | number | { day: string } | { style: number; v: string };
const serial = (day: string) => (Date.parse(`${day}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 864e5;
/** p: a prefix for every tag ("x:"), as some programs write them; d1904: the date system of old Macs. */
function xlsx(sheets: Record<string, Cell[][]>, { p = "", d1904 = false, pack = true, state = {} as Record<string, string> } = {}): Uint8Array {
  const ns = `xmlns${p ? ":x" : ""}="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"`;
  const cell = (c: Cell, r: string) => (typeof c === "string" ? `<${p}c r="${r}" t="inlineStr"><${p}is><${p}t>${c}</${p}t></${p}is></${p}c>`
    : typeof c === "number" ? `<${p}c r="${r}"><${p}v>${c}</${p}v></${p}c>`
      : "day" in c ? `<${p}c r="${r}" s="1"><${p}v>${serial(c.day) - (d1904 ? 1462 : 0)}</${p}v></${p}c>` : `<${p}c r="${r}" s="${c.style}"><${p}v>${c.v}</${p}v></${p}c>`);
  const names = Object.keys(sheets);
  const files: Record<string, string> = {
    "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?><${p}workbook ${ns}><${p}workbookPr${d1904 ? ' date1904="1"' : ""}/><${p}sheets>${names.map((n, i) => `<${p}sheet name="${n}" sheetId="${i + 1}"${state[n] ? ` state="${state[n]}"` : ""} r:id="rId${i + 1}"/>`).join("")}</${p}sheets></${p}workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="worksheet" Target="${i % 2 ? "/xl/" : ""}worksheets/sheet${names.length - i}.xml"/>`).join("")}</Relationships>`,
    "xl/styles.xml": `<${p}styleSheet ${ns}><${p}cellXfs count="3"><${p}xf numFmtId="0"/><${p}xf numFmtId="14"/><${p}xf numFmtId="20"/></${p}cellXfs></${p}styleSheet>`,
  };
  names.forEach((n, i) => {
    files[`xl/worksheets/sheet${names.length - i}.xml`] = `<${p}worksheet ${ns}><${p}sheetData>${sheets[n].map((row, y) => `<${p}row r="${y + 1}">${row.map((c, x) => cell(c, "ABCDEFG"[x] + (y + 1))).join("")}</${p}row>`).join("")}</${p}sheetData></${p}worksheet>`;
  });
  return zip(files, pack);
}
const HEAD = ["Date", "Text", "Amount"];
const DATA: Cell[][] = [HEAD, [{ day: "2026-12-01" }, "Lidl &amp; Co", -45.9], [{ day: "2026-12-02" }, "Salary, December", 2650]];
const CSV = 'Date,Text,Amount\n2026-12-01,Lidl & Co,-45.9\n2026-12-02,"Salary, December",2650';

await is("an ordinary .xlsx", "a.xlsx", xlsx({ Sheet1: DATA }), CSV);
await is("not packed", "a.xlsx", xlsx({ Sheet1: DATA }, { pack: false }), CSV);
await is("tags with a prefix (<x:row>)", "a.xlsx", xlsx({ Sheet1: DATA }, { p: "x:" }), CSV);
await is("dates counted from 1904", "a.xlsx", xlsx({ Sheet1: DATA }, { d1904: true }), CSV);
await is("the transactions are on the second sheet", "a.xlsx", xlsx({ Cover: [["My bank"], ["Statement"]], Transactions: DATA }), CSV);
await is("a sheet per month goes on in the next one", "a.xlsx", xlsx({ November: [HEAD, [{ day: "2026-11-30" }, "Rent", -500]], December: DATA }), CSV.replace("Amount\n", "Amount\n2026-11-30,Rent,-500\n"));
await is("a hidden sheet is left out", "a.xlsx", xlsx({ Lists: [["a"], ["b"], ["c"], ["d"], ["e"]], Transactions: DATA }, { state: { Lists: "hidden" } }), CSV);
await is("a time is a time, and an amount has the digits Excel shows, not those it stores", "a.xlsx",
  xlsx({ S: [["Time", "Sum"], [{ style: 2, v: "0.60416666666666663" }, { style: 0, v: "-45.899999999999999" }], [{ style: 2, v: "0.5" }, { style: 0, v: "0.30000000000000004" }]] }), "Time,Sum\n14:30,-45.9\n12:00,0.3");

// --- XML ------------------------------------------------------------------------------------------------------------
const bal = (type: string, amount: string) => `<Bal><Tp><CdOrPrtry><Cd>${type}</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${amount}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-31</Dt></Dt></Bal>`;
const entry = (amount: string, side: string, name: string, lines: string[]) => `<Ntry><Amt Ccy="EUR">${amount}</Amt><CdtDbtInd>${side}</CdtDbtInd><BookgDt><Dt>2026-12-05</Dt></BookgDt><NtryDtls><TxDtls><RltdPties><Cdtr><Nm>${name}</Nm></Cdtr></RltdPties><RmtInf>${lines.map((l) => `<Ustrd>${l}</Ustrd>`).join("")}</RmtInf></TxDtls></NtryDtls></Ntry>`;
const camt = `<?xml version="1.0" encoding="UTF-8"?><!-- statement --><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><GrpHdr><MsgId>7</MsgId></GrpHdr><Stmt><Id>1</Id><Acct><Id><IBAN>BG80BNBG96611020345678</IBAN></Id></Acct>${bal("OPBD", "100.00")}${bal("CLBD", "44.10")}${bal("CLAV", "44.10")}${entry("45.90", "DBIT", "Lidl", ["Card 1", "Sofia"])}${entry("10.00", "DBIT", "<![CDATA[Billa & Co]]>", ["Card 2"])}</Stmt></BkToCstmrStmt></Document>`;
{
  const { csv } = await read("camt053.xml", utf8(camt)), lines = csv.split("\n");
  check("CAMT.053: the entries, not the balances", lines.at(-2) === "45.90,EUR,DBIT,2026-12-05,Lidl,Card 1; Sofia" && lines.at(-1) === "10.00,EUR,DBIT,2026-12-05,Billa & Co,Card 2", csv);
  check("with names over the columns", lines.at(-3) === "Amt,Amt/@Ccy,CdtDbtInd,BookgDt/Dt,NtryDtls/TxDtls/RltdPties/Cdtr/Nm,NtryDtls/TxDtls/RmtInf/Ustrd", csv);
  check("the account and its closing balance stand above them", lines.some((l) => l.startsWith("Acct,BG80BNBG96611020345678")) && lines.some((l) => l.startsWith("Bal,CLBD,44.10,EUR,CRDT,2026-12-31")), csv);
}
await is("another bank's XML: the payments, though the fees are more", "a.xml",
  utf8(`<s:Statement xmlns:s="urn:x"><s:Fees><s:Fee>1</s:Fee><s:Fee>2</s:Fee><s:Fee>3</s:Fee></s:Fees><s:Payments><s:Payment id="1"><s:Day>2026-12-01</s:Day><s:Sum>-5</s:Sum><s:To>Bakery</s:To></s:Payment><s:Payment id="2"><s:Day>2026-12-02</s:Day><s:Sum>7</s:Sum></s:Payment></s:Payments></s:Statement>`),
  "@id,Day,Sum,To\n1,2026-12-01,-5,Bakery\n2,2026-12-02,7,");
{
  const pay = (day: string, sum: string, to: string) => `<T><Day>${day}</Day><Sum>${sum}</Sum><To>${to}</To></T>`, rate = (c: string) => `<Rate currency="${c}">1.1</Rate>`;
  await is("two accounts in one file: nothing is left out, and rates are no payments", "a.xml",
    utf8(`<Bank>${["USD", "GBP", "CHF", "PLN"].map(rate).join("")}<Account no="1">${pay("2026-12-01", "-5", "Bakery") + pay("2026-12-02", "7", "Ana") + pay("2026-12-02", "-1", "Kiosk")}</Account><Account no="2">${pay("2026-12-03", "-9", "Lidl &#1080; &#x43A;o")}</Account></Bank>`),
    "Day,Sum,To\n2026-12-01,-5,Bakery\n2026-12-02,7,Ana\n2026-12-02,-1,Kiosk\n2026-12-03,-9,Lidl и кo");
}
await is('an "Excel 2003" XML: its rows, with empty cells in place', "a.xls",
  utf8(`<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Info"><Table><Row><Cell><Data ss:Type="String">Bank</Data></Cell></Row></Table></Worksheet><Worksheet ss:Name="S"><Table><Row><Cell><Data ss:Type="String">Date</Data></Cell><Cell><Data ss:Type="String">Text</Data></Cell><Cell><Data ss:Type="String">Amount</Data></Cell></Row><Row><Cell><Data ss:Type="DateTime">2026-12-01T00:00:00.000</Data></Cell><Cell ss:Index="3"><Data ss:Type="Number">-45.9</Data></Cell></Row></Table></Worksheet></Workbook>`),
  "Date,Text,Amount\n2026-12-01,,-45.9");
for (const broken of ["<a><b></a>", "<a><b>1</b>", "<a", "<a>1 < 2</a>"]) await is(`broken XML is refused: ${broken}`, "a.xml", utf8(broken), "ERROR bad_xml");
await is("an old binary .xls is refused with its own message", "a.xls", Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0]), "ERROR old_xls");

// --- code pages -----------------------------------------------------------------------------------------------------
const excelHead = `<html xmlns:v="urn:schemas-microsoft-com:vml"\nxmlns:o="urn:schemas-microsoft-com:office:office"\nxmlns:x="urn:schemas-microsoft-com:office:excel"\nxmlns="http://www.w3.org/TR/REC-html40">\n\n<head>\n<meta http-equiv=Content-Type content="text/html; charset=windows-1251">`;
check("Excel's web page: the code page is named far behind the start", decode(bytes(`${excelHead}<table><tr><td>Дата</td><td>Основание</td></tr></table>`)).includes("<td>Дата</td><td>Основание</td>"), decode(bytes(excelHead + "Дата")).slice(-20));
check("and it counts, whatever the app's language would suggest", decode(bytes(`${excelHead.replace("1251", "1250")}<td>Żabka, opłata</td>`, { ł: 0xb3, Ż: 0xaf })).endsWith("<td>Żabka, opłata</td>"));
check("nothing named: Cyrillic is recognised", decode(bytes("Дата;Основание;Сума\n01.12.2026;Наем;-500")) === "Дата;Основание;Сума\n01.12.2026;Наем;-500");
check("a wrong label doesn't spoil UTF-8", decode(utf8('<?xml version="1.0" encoding="windows-1251"?><a>Дата</a>')).includes("<a>Дата</a>"));
check("UTF-8 with a text cut in the middle of a letter stays UTF-8", decode(utf8("Плащане на стоки").slice(0, -1)) === "Плащане на сток\uFFFD", decode(utf8("Плащане на стоки").slice(0, -1)));
check("UTF-16, as Excel saves Unicode text", decode(Uint8Array.from([0xff, 0xfe, ...new Uint8Array(new Uint16Array([..."Дата\tСума"].map((c) => c.charCodeAt(0))).buffer)])) === "Дата\tСума");
await is("a CSV in windows-1251 reaches the server readable", "a.csv", bytes("Дата,Сума\n01.12.2026,-500"), "Дата,Сума\n01.12.2026,-500");
await is('a text file called ".xls"', "a.xls", bytes("Дата\tСума\n01.12.2026\t-500"), "Дата\tСума\n01.12.2026\t-500");
await activate("pl");
check("Polish: central European letters", decode(bytes("Data;Opłata;Kwota\n1;Żabka;5", { ł: 0xb3, Ż: 0xaf })) === "Data;Opłata;Kwota\n1;Żabka;5", decode(bytes("Opłata", { ł: 0xb3 })));
await activate("de");
check("German: western letters", decode(bytes("Datum;Empfänger;Betrag\n1;Müller;5", { ä: 0xe4, ü: 0xfc })) === "Datum;Empfänger;Betrag\n1;Müller;5");
{
  const plain = new File([utf8("a,b\n1,2") as BlobPart], "a.csv"), pdf = new File([Uint8Array.from([0x25, 0x50, 0xff]) as BlobPart], "a.pdf");
  check("what needs no change stays the same file", (await asImportable(plain)) === plain && (await asImportable(pdf)) === pdf);
}
done();
