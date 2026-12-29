/** The parts of pdfkit 0.21.0 (exact version in package.json) the PDF export uses; the package brings no types. */
declare module 'pdfkit' {
  import type { Readable } from 'node:stream';

  export interface PdfRef {
    data: Record<string, unknown>;
    write(chunk: string | Uint8Array): void;
    end(chunk?: string | Uint8Array): void;
  }
  /** A text set in a font: which letters, where */
  export interface GlyphRun {
    glyphs: unknown[];
    positions: unknown[];
    advanceWidth: number;
  }
  export interface PdfFont {
    id: string;
    /** fontkit font */
    font: { hasGlyphForCodePoint(codePoint: number): boolean };
    /** Sets one word (with the space after it); `text()` and `widthOfString()` ask `layoutCached` for every word */
    layoutRun(text: string): GlyphRun;
    layoutCached(text: string): GlyphRun;
    ref(): PdfRef;
    /** Glyph numbers in the embedded part of the font, as hex */
    encode(text: string): [glyphs: string[], positions: unknown[]];
  }
  export interface PdfDocumentOptions {
    autoFirstPage?: boolean;
    bufferPages?: boolean;
    compress?: boolean;
    /** null: none of the built-in fonts is loaded */
    font?: string | null;
    fontLayoutCache?: boolean;
    lang?: string;
    info?: Record<string, string | Date>;
  }
  export default class PDFDocument extends Readable {
    constructor(options?: PdfDocumentOptions);
    page: { width: number; height: number; xobjects: Record<string, PdfRef> };
    _font: PdfFont;
    addPage(options?: { size?: [number, number]; margin?: number }): this;
    addContent(content: string): this;
    ref(data: Record<string, unknown>): PdfRef;
    registerFont(name: string, src: Uint8Array): this;
    font(name: string): this;
    fontSize(size: number): this;
    fillColor(color: string): this;
    strokeColor(color: string): this;
    lineWidth(width: number): this;
    rect(x: number, y: number, w: number, h: number): this;
    moveTo(x: number, y: number): this;
    lineTo(x: number, y: number): this;
    fill(color?: string): this;
    stroke(color?: string): this;
    widthOfString(text: string): number;
    text(text: string, x: number, y: number, options?: { lineBreak?: boolean; baseline?: 'alphabetic' }): this;
    end(): void;
  }
}
