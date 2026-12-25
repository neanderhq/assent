import PDFDocument from "pdfkit";
import { join } from "node:path";
import type { Order, Purchase } from "./purchases";
import { amountText } from "./validation";

export function numberLabel(number: number) {
  return "PO-" + String(number).padStart(6,"0");
}

function csvField(value: string | null) {
  const text = value ?? "";
  const safe = /^[\s\uFEFF\u200B]*[=+\-@\t\r\n]/u.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"','""') + '"';
}

export function approvalCsv(rows: Purchase[]) {
  return [
    "Request ID,Revision,Title,Vendor,Currency,Approved amount,Department,Category,Requester,Approved by,Approved at,Assent PO",
    ...rows.map((r) => [r.id,String(r.revision),r.title,r.vendor,r.currency,amountText(r.amount_minor,r.currency),
      r.department,r.category,r.requester_name,r.decision_by,r.decided_at ? new Date(r.decided_at).toISOString() : "",r.po_number ? numberLabel(r.po_number) : ""].map(csvField).join(",")),
  ].join("\r\n") + "\r\n";
}

export async function orderPdf(order: Order): Promise<Uint8Array<ArrayBuffer>> {
  const doc = new PDFDocument({size:"A4", margin:54, info:{
    Title:"Purchase order " + numberLabel(order.number), Author:"Neander Purchase Approvals",
    CreationDate:new Date(order.issued_at), ModDate:new Date(order.issued_at),
  }});
  const done = new Promise<Uint8Array<ArrayBuffer>>((resolve,reject) => {
    const chunks: Buffer[] = [];
    doc.on("data",(chunk) => chunks.push(chunk));
    doc.on("end",() => resolve(Uint8Array.from(Buffer.concat(chunks))));
    doc.on("error",reject);
  });
  const issued = new Date(order.issued_at).toISOString().slice(0,10);
  doc.fillColor("#263274").font("Helvetica-Bold").fontSize(15).text("ASSENT");
  doc.moveDown(1.3).fillColor("#171b2a").fontSize(28).text("Purchase order");
  doc.moveDown(0.3).fontSize(13).text(numberLabel(order.number) + "  /  " + issued);
  doc.moveDown(1.2);
  const fields = [
    ["Purchasing organization",order.buyer_name],["Vendor",order.vendor],["Purchase",order.title],
    ["Approved total",order.currency + " " + amountText(order.amount_minor,order.currency)],
    ["Department",order.department],["Category",order.category],
    ["Approved by",order.decision_by ?? ""],["Approved request",order.id + " / revision " + order.revision],
    ["Business reason",order.reason],
  ];
  doc.registerFont("Assent document",join(process.cwd(),"server","fonts","NotoSansJP.ttf"));
  for (const [label,value] of fields) {
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#434c63").text(label);
    doc.font("Assent document").fontSize(12).fillColor("#171b2a").text(value);
    doc.moveDown(0.7);
  }
  doc.end();
  return done;
}
