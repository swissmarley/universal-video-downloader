/**
 * A small, dependency-free XML parser for DASH manifests.
 *
 * Service workers have no DOMParser, and this code must also run under Node for tests,
 * so the manifest is parsed by hand. It supports what MPDs use: elements, attributes,
 * text, CDATA, comments and the predefined entities. DOCTYPE declarations are skipped and
 * never expanded, which rules out entity-expansion attacks by construction.
 */
import { UvdError } from '../shared/errors';

export interface XmlElement {
  /** Qualified name as written, e.g. "cenc:pssh". */
  name: string;
  /** Name without namespace prefix, e.g. "pssh". */
  local: string;
  attributes: Record<string, string>;
  children: XmlElement[];
  /** Concatenated direct text content, trimmed. */
  text: string;
}

const MAX_DEPTH = 64;
const MAX_ELEMENTS = 500_000;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

function malformed(message: string): UvdError {
  return new UvdError('MALFORMED_MANIFEST', { message: `The manifest is not well-formed XML (${message}).` });
}

function parseAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern = /([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    attributes[match[1]!] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return attributes;
}

/** Finds the `>` that closes a tag starting at `from`, ignoring `>` inside quoted values. */
function findTagEnd(text: string, from: number): number {
  let quote = '';
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return i;
    }
  }
  return -1;
}

export function parseXml(text: string): XmlElement {
  let root: XmlElement | null = null;
  const stack: XmlElement[] = [];
  const textParts: string[][] = [];
  let count = 0;
  let i = 0;
  const length = text.length;

  const appendText = (value: string) => {
    if (stack.length > 0) textParts[textParts.length - 1]!.push(value);
  };

  while (i < length) {
    const lt = text.indexOf('<', i);
    if (lt === -1) {
      appendText(decodeXmlEntities(text.slice(i)));
      break;
    }
    if (lt > i) appendText(decodeXmlEntities(text.slice(i, lt)));

    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end === -1) throw malformed('unterminated comment');
      i = end + 3;
    } else if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      if (end === -1) throw malformed('unterminated CDATA section');
      appendText(text.slice(lt + 9, end));
      i = end + 3;
    } else if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      if (end === -1) throw malformed('unterminated processing instruction');
      i = end + 2;
    } else if (text.startsWith('<!', lt)) {
      // DOCTYPE or other declaration: skip it, including any internal subset.
      let depth = 0;
      let j = lt + 2;
      for (; j < length; j++) {
        const c = text[j];
        if (c === '[') depth++;
        else if (c === ']') depth--;
        else if (c === '>' && depth <= 0) break;
      }
      if (j >= length) throw malformed('unterminated declaration');
      i = j + 1;
    } else if (text.startsWith('</', lt)) {
      const end = text.indexOf('>', lt + 2);
      if (end === -1) throw malformed('unterminated closing tag');
      const name = text.slice(lt + 2, end).trim();
      const open = stack.pop();
      const parts = textParts.pop();
      if (!open || open.name !== name) throw malformed(`unexpected closing tag </${name}>`);
      open.text = (parts ?? []).join('').trim();
      i = end + 1;
    } else {
      const end = findTagEnd(text, lt + 1);
      if (end === -1) throw malformed('unterminated tag');
      let body = text.slice(lt + 1, end);
      const selfClosing = body.endsWith('/');
      if (selfClosing) body = body.slice(0, -1);
      const nameMatch = /^([^\s/]+)/.exec(body);
      if (!nameMatch) throw malformed('tag without a name');
      const name = nameMatch[1]!;
      if (++count > MAX_ELEMENTS) throw new UvdError('TOO_LARGE', { message: 'The manifest has too many elements to process.' });
      const colon = name.indexOf(':');
      const element: XmlElement = {
        name,
        local: colon === -1 ? name : name.slice(colon + 1),
        attributes: parseAttributes(body.slice(name.length)),
        children: [],
        text: '',
      };
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(element);
      else if (!root) root = element;
      else throw malformed('more than one root element');
      if (!selfClosing) {
        if (stack.length >= MAX_DEPTH) throw malformed('nesting too deep');
        stack.push(element);
        textParts.push([]);
      }
      i = end + 1;
    }
  }

  if (stack.length > 0) throw malformed(`unclosed element <${stack[stack.length - 1]!.name}>`);
  if (!root) throw malformed('no root element');
  return root;
}

export function childrenNamed(element: XmlElement, local: string): XmlElement[] {
  return element.children.filter((child) => child.local === local);
}

export function firstChild(element: XmlElement, local: string): XmlElement | undefined {
  return element.children.find((child) => child.local === local);
}
