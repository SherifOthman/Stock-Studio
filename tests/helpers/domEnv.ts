import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

// Resolve jsdom cleanly from mcp-server/node_modules (zero duplicate packages required)
const jsdomPkgPath = path.resolve(__dirname, '../../mcp-server/node_modules/jsdom');
const { JSDOM } = require(jsdomPkgPath) as {
  JSDOM: new (html?: string, options?: { url?: string }) => {
    window: Window & typeof globalThis & {
      DOMParser: typeof DOMParser;
      XMLSerializer: typeof XMLSerializer;
      Node: typeof Node;
      Element: typeof Element;
      HTMLElement: typeof HTMLElement;
      SVGElement: typeof SVGElement;
      CustomEvent: typeof CustomEvent;
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
      WheelEvent: typeof WheelEvent;
    };
  };
};

class PolyfillDOMPoint {
  x: number;
  y: number;
  z: number;
  w: number;
  constructor(x = 0, y = 0, z = 0, w = 1) {
    this.x = x;
    this.y = y;
    this.z = z;
    this.w = w;
  }
  matrixTransform(m: PolyfillDOMMatrix): PolyfillDOMPoint {
    return new PolyfillDOMPoint(
      m.a * this.x + m.c * this.y + m.e,
      m.b * this.x + m.d * this.y + m.f,
      this.z,
      this.w
    );
  }
}

class PolyfillDOMMatrix {
  a = 1;
  b = 0;
  c = 0;
  d = 1;
  e = 0;
  f = 0;

  constructor(init?: number[] | string) {
    if (Array.isArray(init) && init.length >= 6) {
      [this.a, this.b, this.c, this.d, this.e, this.f] = init;
    } else if (typeof init === 'string' && init.trim()) {
      // Match real browser CSS DOMMatrix parser behavior:
      // CSS transform syntax requires units on translate(...) / rotate(...deg) and rejects unitless SVG syntax.
      const trimmed = init.trim();
      const matrixMatch = trimmed.match(/^matrix\(([^)]+)\)$/i);
      if (matrixMatch) {
        const nums = matrixMatch[1]
          .split(/[\s,]+/)
          .map(Number)
          .filter((n) => Number.isFinite(n));
        if (nums.length === 6) {
          [this.a, this.b, this.c, this.d, this.e, this.f] = nums;
          return;
        }
      }
      throw new SyntaxError(`Unsupported CSS DOMMatrix string: ${trimmed}`);
    }
  }

  private copyFrom(m: PolyfillDOMMatrix): this {
    this.a = m.a;
    this.b = m.b;
    this.c = m.c;
    this.d = m.d;
    this.e = m.e;
    this.f = m.f;
    return this;
  }

  multiply(m: PolyfillDOMMatrix): PolyfillDOMMatrix {
    return new PolyfillDOMMatrix([
      this.a * m.a + this.c * m.b,
      this.b * m.a + this.d * m.b,
      this.a * m.c + this.c * m.d,
      this.b * m.c + this.d * m.d,
      this.a * m.e + this.c * m.f + this.e,
      this.b * m.e + this.d * m.f + this.f,
    ]);
  }

  multiplySelf(m: PolyfillDOMMatrix): this {
    return this.copyFrom(this.multiply(m));
  }

  translate(tx: number, ty = 0): PolyfillDOMMatrix {
    return this.multiply(new PolyfillDOMMatrix([1, 0, 0, 1, tx, ty]));
  }

  translateSelf(tx: number, ty = 0): this {
    return this.copyFrom(this.translate(tx, ty));
  }

  scale(sx: number, sy = sx): PolyfillDOMMatrix {
    return this.multiply(new PolyfillDOMMatrix([sx, 0, 0, sy, 0, 0]));
  }

  scaleSelf(sx: number, sy = sx): this {
    return this.copyFrom(this.scale(sx, sy));
  }

  rotate(deg: number): PolyfillDOMMatrix {
    const r = (deg * Math.PI) / 180;
    const cos = Math.cos(r);
    const sin = Math.sin(r);
    return this.multiply(new PolyfillDOMMatrix([cos, sin, -sin, cos, 0, 0]));
  }

  rotateSelf(deg: number): this {
    return this.copyFrom(this.rotate(deg));
  }

  skewX(deg: number): PolyfillDOMMatrix {
    const t = Math.tan((deg * Math.PI) / 180);
    return this.multiply(new PolyfillDOMMatrix([1, 0, t, 1, 0, 0]));
  }

  skewXSelf(deg: number): this {
    return this.copyFrom(this.skewX(deg));
  }

  skewY(deg: number): PolyfillDOMMatrix {
    const t = Math.tan((deg * Math.PI) / 180);
    return this.multiply(new PolyfillDOMMatrix([1, t, 0, 1, 0, 0]));
  }

  skewYSelf(deg: number): this {
    return this.copyFrom(this.skewY(deg));
  }

  inverse(): PolyfillDOMMatrix {
    const det = this.a * this.d - this.b * this.c;
    if (Math.abs(det) < 1e-12) {
      return new PolyfillDOMMatrix([NaN, NaN, NaN, NaN, NaN, NaN]);
    }
    return new PolyfillDOMMatrix([
      this.d / det,
      -this.b / det,
      -this.c / det,
      this.a / det,
      (this.c * this.f - this.d * this.e) / det,
      (this.b * this.e - this.a * this.f) / det,
    ]);
  }
}

let initialized = false;

export function installTestDomEnv(): void {
  if (initialized) return;
  initialized = true;

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:3000/',
  });
  const win = dom.window;

  const assignGlobal = (key: string, value: unknown) => {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  };

  assignGlobal('window', win);
  assignGlobal('document', win.document);
  assignGlobal('DOMParser', win.DOMParser);
  assignGlobal('XMLSerializer', win.XMLSerializer);
  assignGlobal('Node', win.Node);
  assignGlobal('Element', win.Element);
  assignGlobal('HTMLElement', win.HTMLElement);
  assignGlobal('HTMLFormElement', win.HTMLFormElement);
  assignGlobal('HTMLInputElement', win.HTMLInputElement);
  assignGlobal('HTMLButtonElement', win.HTMLButtonElement);
  assignGlobal('HTMLSelectElement', win.HTMLSelectElement);
  assignGlobal('DocumentFragment', win.DocumentFragment);
  assignGlobal('SVGElement', win.SVGElement);
  assignGlobal('CustomEvent', win.CustomEvent);
  assignGlobal('Event', win.Event);
  assignGlobal('MouseEvent', win.MouseEvent);
  assignGlobal('WheelEvent', win.WheelEvent);
  assignGlobal('KeyboardEvent', win.KeyboardEvent);
  assignGlobal('localStorage', win.localStorage);
  assignGlobal('sessionStorage', win.sessionStorage);
  assignGlobal('getComputedStyle', win.getComputedStyle.bind(win));
  assignGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0));
  assignGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  assignGlobal('MutationObserver', win.MutationObserver);
  assignGlobal('NodeFilter', win.NodeFilter);
  assignGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });

  if (typeof globalThis.CSS === 'undefined') {
    assignGlobal('CSS', {
      escape: (s: string) => s.replace(/([^\w-])/g, '\\$1'),
    });
  }

  assignGlobal('DOMMatrix', PolyfillDOMMatrix);
  assignGlobal('DOMPoint', PolyfillDOMPoint);
  (win as unknown as Record<string, unknown>).DOMMatrix = PolyfillDOMMatrix;
  (win as unknown as Record<string, unknown>).DOMPoint = PolyfillDOMPoint;

  // Minimal SVGElement layout shims for JSDOM
  const svgProto = win.SVGElement?.prototype as unknown as Record<string, unknown> | undefined;
  if (svgProto) {
    if (typeof svgProto.getCTM !== 'function') {
      svgProto.getCTM = () => new PolyfillDOMMatrix();
    }
    if (typeof svgProto.getBBox !== 'function') {
      svgProto.getBBox = function (this: Element) {
        const tag = this.tagName?.toLowerCase();
        if (tag === 'rect') {
          return {
            x: parseFloat(this.getAttribute('x') || '0') || 0,
            y: parseFloat(this.getAttribute('y') || '0') || 0,
            width: parseFloat(this.getAttribute('width') || '0') || 0,
            height: parseFloat(this.getAttribute('height') || '0') || 0,
          };
        }
        if (tag === 'circle') {
          const cx = parseFloat(this.getAttribute('cx') || '0') || 0;
          const cy = parseFloat(this.getAttribute('cy') || '0') || 0;
          const r = parseFloat(this.getAttribute('r') || '0') || 0;
          return { x: cx - r, y: cy - r, width: r * 2, height: r * 2 };
        }
        return { x: 0, y: 0, width: 100, height: 100 };
      };
    }
  }

  if (typeof URL.createObjectURL !== 'function') {
    URL.createObjectURL = () => 'blob:test-object-url';
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    URL.revokeObjectURL = () => {};
  }
}

installTestDomEnv();
