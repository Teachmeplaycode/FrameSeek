import JSZip from "jszip";
import { MATH_NS, renderOmml } from "./omml";

const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const DOCUMENT_PATH = "word/document.xml";

function isElement(node: Node | null, namespace: string, local: string): node is Element {
  return !!node && node.nodeType === 1
    && (node as Element).namespaceURI === namespace
    && (node as Element).localName === local;
}

function textElement(owner: Document, text: string): Element {
  const element = owner.createElementNS(WORD_NS, "w:t");
  element.setAttributeNS(XML_NS, "xml:space", "preserve");
  element.textContent = text;
  return element;
}

function runElement(owner: Document, text: string): Element {
  const run = owner.createElementNS(WORD_NS, "w:r");
  run.appendChild(textElement(owner, text));
  return run;
}

function replaceMath(math: Element): void {
  const parent = math.parentNode;
  const owner = math.ownerDocument;
  if (!parent || !owner) return;
  const text = renderOmml(math);
  const replacement = isElement(parent, WORD_NS, "r")
    ? textElement(owner, text)
    : runElement(owner, text);
  parent.replaceChild(replacement, math);
}

function replaceMathPara(para: Element): void {
  const parent = para.parentNode;
  const owner = para.ownerDocument;
  if (!parent || !owner) return;
  const runs = Array.from(para.children)
    .filter((child) => child.namespaceURI === MATH_NS && child.localName === "oMath")
    .map((child) => runElement(owner, renderOmml(child)));
  for (const run of runs) parent.insertBefore(run, para);
  parent.removeChild(para);
}

export async function convertDocxMath(arrayBuffer: ArrayBuffer): Promise<ArrayBuffer> {
  try {
    const zip = await JSZip.loadAsync(arrayBuffer);
    const entry = zip.file(DOCUMENT_PATH);
    if (!entry) return arrayBuffer;
    const xml = await entry.async("string");
    const document = new DOMParser().parseFromString(xml, "application/xml");
    if (
      document.getElementsByTagNameNS(MATH_NS, "oMath").length === 0
      && document.getElementsByTagNameNS(MATH_NS, "oMathPara").length === 0
    ) {
      return arrayBuffer;
    }
    for (const para of Array.from(document.getElementsByTagNameNS(MATH_NS, "oMathPara"))) {
      replaceMathPara(para);
    }
    for (const math of Array.from(document.getElementsByTagNameNS(MATH_NS, "oMath"))) {
      replaceMath(math);
    }
    zip.file(DOCUMENT_PATH, new XMLSerializer().serializeToString(document));
    return (await zip.generateAsync({ type: "arraybuffer" })) as ArrayBuffer;
  } catch {
    return arrayBuffer;
  }
}
