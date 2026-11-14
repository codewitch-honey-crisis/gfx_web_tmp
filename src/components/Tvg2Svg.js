// Tvg2Svg.js - converts a TinyVG (.tvg) document into equivalent SVG markup
// Copyright (C) 2025 by honey the codewitch
// MIT License
//
// The SVG/TVG generator uses this to feed TinyVG files through the same code generator as SVGs
// (Svg2Gfx.js), and to preview them with a plain <img>. Unlike TinyVG.js it builds a string and
// needs no DOM, so it works on a detached document and never touches the page.
//
// Main entry points:
//   tvgIsTvg(data)    -> true if the ArrayBuffer/typed array starts with a TinyVG v1 header
//   tvgToSvg(data)    -> { svg, width, height, warnings, info }
//
// The decoding follows the TinyVG specification (https://tinyvg.tech) and the reader in
// gfx (src/source/gfx_tvg.cpp):
//  - Units are signed fixed point numbers, divided by 2^scale
//  - fills use the even-odd rule
//  - arc sweep flags are inverted relative to SVG ("left turn" in TVG == sweep 0 in SVG)
//  - radial gradients are centered on point 0, with the radius reaching point 1
//  - lines have round caps and joins (the spec defines a line as a Minkowski sum with a circle)

const MAGIC0 = 0x72;
const MAGIC1 = 0x56;

const CMD_NAMES = [
    "end", "fill polygon", "fill rectangles", "fill path", "draw lines", "draw line loop",
    "draw line strip", "draw line path", "outline fill polygon", "outline fill rectangles",
    "outline fill path", "text hint",
];
const COLOR_ENCODINGS = ["RGBA 8888", "RGB 565", "RGBA F32", "custom"];
const COORD_RANGES = ["default (16-bit)", "reduced (8-bit)", "enhanced (32-bit)"];

const toBuffer = (data) => {
    if (data instanceof ArrayBuffer) return data;
    if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    throw new Error("TinyVG: expected an ArrayBuffer");
};

/** True if the data starts with a TinyVG version 1 header. */
export const tvgIsTvg = (data) => {
    try {
        const view = new DataView(toBuffer(data));
        return view.byteLength > 4 && view.getUint8(0) === MAGIC0 && view.getUint8(1) === MAGIC1 && view.getUint8(2) === 1;
    } catch {
        return false;
    }
};

class Reader {
    constructor(buffer) {
        this.view = new DataView(buffer);
        this.pos = 0;
        this.scale = 0;
        this.range = 0;
        this.colorEncoding = 0;
    }
    need(n) {
        if (this.pos + n > this.view.byteLength) throw new Error("TinyVG: unexpected end of file");
    }
    u8() { this.need(1); return this.view.getUint8(this.pos++); }
    varUInt() {
        let result = 0;
        for (let i = 0; i < 5; ++i) {
            const b = this.u8();
            // multiply instead of shifting so values over 2^31 stay positive
            result += (b & 0x7F) * Math.pow(2, 7 * i);
            if ((b & 0x80) === 0) return result;
        }
        throw new Error("TinyVG: invalid variable length integer");
    }
    // header width/height (unsigned, 0 means the maximum for the range, as gfx reads it)
    dimension() {
        let v;
        switch (this.range) {
            case 0: this.need(2); v = this.view.getUint16(this.pos, true); this.pos += 2; return v === 0 ? 0xFFFF : v;
            case 1: this.need(1); v = this.view.getUint8(this.pos); this.pos += 1; return v === 0 ? 0xFF : v;
            default: this.need(4); v = this.view.getUint32(this.pos, true); this.pos += 4; return v === 0 ? 0xFFFFFFFF : v;
        }
    }
    // a signed fixed point Unit
    unit() {
        let v;
        switch (this.range) {
            case 0: this.need(2); v = this.view.getInt16(this.pos, true); this.pos += 2; break;
            case 1: this.need(1); v = this.view.getInt8(this.pos); this.pos += 1; break;
            default: this.need(4); v = this.view.getInt32(this.pos, true); this.pos += 4; break;
        }
        return v / Math.pow(2, this.scale);
    }
    point() { const x = this.unit(); const y = this.unit(); return { x, y }; }
    color() {
        switch (this.colorEncoding) {
            case 0: {
                const r = this.u8(), g = this.u8(), b = this.u8(), a = this.u8();
                return { r: r / 255, g: g / 255, b: b / 255, a: a / 255 };
            }
            case 1: {
                this.need(2);
                const v = this.view.getUint16(this.pos, true); this.pos += 2;
                return { r: (v & 0x1F) / 31, g: ((v >>> 5) & 0x3F) / 63, b: ((v >>> 11) & 0x1F) / 31, a: 1 };
            }
            case 2: {
                this.need(16);
                const r = this.view.getFloat32(this.pos, true);
                const g = this.view.getFloat32(this.pos + 4, true);
                const b = this.view.getFloat32(this.pos + 8, true);
                const a = this.view.getFloat32(this.pos + 12, true);
                this.pos += 16;
                return { r, g, b, a };
            }
            default:
                throw new Error("TinyVG: custom color encodings are not supported");
        }
    }
}

// numbers in TVG are dyadic fractions, so they print exactly; this just trims float noise from
// gradient radii and clamps -0
const num = (v) => {
    const r = Number(v.toFixed(6));
    return Object.is(r, -0) ? "0" : String(r);
};
const hex2 = (c) => {
    const v = Math.round(Math.min(1, Math.max(0, c)) * 255);
    return (v < 16 ? "0" : "") + v.toString(16);
};
const escapeAttr = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const attrs = (obj) => {
    let s = "";
    for (const k in obj) if (obj[k] !== undefined && obj[k] !== null) s += ` ${k}="${escapeAttr(obj[k])}"`;
    return s;
};

class Converter {
    constructor(buffer) {
        this.r = new Reader(buffer);
        this.colors = [];
        this.defs = [];
        this.body = [];
        this.gradCount = 0;
        this.warnings = [];
        this.warned = new Set();
        this.commands = {};
    }
    warn(msg) {
        if (this.warned.has(msg)) return;
        this.warned.add(msg);
        this.warnings.push(msg);
    }
    colorAt(index) {
        if (index >= this.colors.length) throw new Error(`TinyVG: color index ${index} is out of range`);
        return this.colors[index];
    }
    style(kind) {
        const r = this.r;
        switch (kind) {
            case 0: return { kind, flat: r.varUInt() };
            case 1:
            case 2: {
                const p0 = r.point(), p1 = r.point();
                const c0 = r.varUInt(), c1 = r.varUInt();
                return { kind, p0, p1, c0, c1 };
            }
            default: throw new Error("TinyVG: invalid style kind");
        }
    }
    stop(offset, c) {
        const col = this.colorAt(c);
        return `<stop${attrs({ offset, "stop-color": `#${hex2(col.r)}${hex2(col.g)}${hex2(col.b)}`, "stop-opacity": col.a < 1 ? num(Math.max(0, col.a)) : undefined })}/>`;
    }
    // returns the attributes that paint a shape with this style, as fill or stroke
    paint(style, prop) {
        if (style.kind === 0) {
            const col = this.colorAt(style.flat);
            const a = Math.min(1, Math.max(0, col.a));
            return {
                [prop]: `#${hex2(col.r)}${hex2(col.g)}${hex2(col.b)}`,
                [`${prop}-opacity`]: a < 1 ? num(a) : undefined,
            };
        }
        const id = `tvg_gradient_${++this.gradCount}`;
        const stops = this.stop("0", style.c0) + this.stop("1", style.c1);
        if (style.kind === 1) {
            this.defs.push(`<linearGradient${attrs({ id, gradientUnits: "userSpaceOnUse", x1: num(style.p0.x), y1: num(style.p0.y), x2: num(style.p1.x), y2: num(style.p1.y) })}>${stops}</linearGradient>`);
        } else {
            const radius = Math.hypot(style.p1.x - style.p0.x, style.p1.y - style.p0.y);
            this.defs.push(`<radialGradient${attrs({ id, gradientUnits: "userSpaceOnUse", cx: num(style.p0.x), cy: num(style.p0.y), r: num(radius) })}>${stops}</radialGradient>`);
        }
        return { [prop]: `url(#${id})` };
    }
    lineWidth(w) {
        if (w < 0) {
            this.warn("negative line width treated as positive");
            w = -w;
        }
        // the spec says a line is always at least a display pixel wide, so 0 is still visible
        return num(w === 0 ? 1 : w);
    }
    emit(name, a) { this.body.push(`<${name}${attrs(a)}/>`); }

    // reads one path segment into SVG path data
    segment(count) {
        const r = this.r;
        const start = r.point();
        let d = `M${num(start.x)} ${num(start.y)}`;
        for (let i = 0; i < count; ++i) {
            const tag = r.u8();
            if ((tag >>> 4) & 1) {
                r.unit();
                this.warn("per-segment line width changes inside a path are not supported and were ignored");
            }
            switch (tag & 7) {
                case 0: { const p = r.point(); d += `L${num(p.x)} ${num(p.y)}`; break; }
                case 1: d += `H${num(r.unit())}`; break;
                case 2: d += `V${num(r.unit())}`; break;
                case 3: {
                    const c1 = r.point(), c2 = r.point(), p = r.point();
                    d += `C${num(c1.x)} ${num(c1.y)} ${num(c2.x)} ${num(c2.y)} ${num(p.x)} ${num(p.y)}`;
                    break;
                }
                case 4: {
                    const flags = r.u8();
                    const radius = r.unit();
                    const p = r.point();
                    d += `A${num(radius)} ${num(radius)} 0 ${flags & 1} ${1 - ((flags >>> 1) & 1)} ${num(p.x)} ${num(p.y)}`;
                    break;
                }
                case 5: {
                    const flags = r.u8();
                    const rx = r.unit(), ry = r.unit(), rot = r.unit();
                    const p = r.point();
                    d += `A${num(rx)} ${num(ry)} ${num(rot)} ${flags & 1} ${1 - ((flags >>> 1) & 1)} ${num(p.x)} ${num(p.y)}`;
                    break;
                }
                case 6: d += "Z"; break;
                case 7: {
                    const c = r.point(), p = r.point();
                    d += `Q${num(c.x)} ${num(c.y)} ${num(p.x)} ${num(p.y)}`;
                    break;
                }
            }
        }
        return d;
    }
    path(segmentCount) {
        const sizes = [];
        for (let i = 0; i < segmentCount; ++i) sizes.push(this.r.varUInt() + 1);
        return sizes.map((n) => this.segment(n)).join("");
    }
    points(count) {
        const pts = [];
        for (let i = 0; i < count; ++i) { const p = this.r.point(); pts.push(`${num(p.x)},${num(p.y)}`); }
        return pts.join(" ");
    }
    rect() {
        const p = this.r.point();
        const w = this.r.unit(), h = this.r.unit();
        return { x: num(p.x), y: num(p.y), width: num(w), height: num(h) };
    }
    textHint() {
        const r = this.r;
        r.point(); r.unit(); r.unit();
        const len = r.varUInt();
        r.need(len); r.pos += len;
        const glyphs = r.varUInt();
        for (let i = 0; i < glyphs * 2; ++i) r.unit();
    }

    commandsLoop() {
        const r = this.r;
        const FILL = { stroke: "none" };
        const LINE = { fill: "none" };
        for (; ;) {
            const cmd = r.u8();
            const index = cmd & 0x3F;
            const kind = (cmd >>> 6) & 3;
            if (index === 0) return;
            if (index >= CMD_NAMES.length) throw new Error(`TinyVG: invalid command 0x${cmd.toString(16)}`);
            this.commands[CMD_NAMES[index]] = (this.commands[CMD_NAMES[index]] ?? 0) + 1;
            switch (index) {
                case 1: { // fill polygon
                    const count = r.varUInt() + 1;
                    const fill = this.paint(this.style(kind), "fill");
                    this.emit("polygon", { points: this.points(count), ...fill, ...FILL });
                    break;
                }
                case 2: { // fill rectangles
                    const count = r.varUInt() + 1;
                    const fill = this.paint(this.style(kind), "fill");
                    for (let i = 0; i < count; ++i) this.emit("rect", { ...this.rect(), ...fill, ...FILL });
                    break;
                }
                case 3: { // fill path
                    const count = r.varUInt() + 1;
                    const fill = this.paint(this.style(kind), "fill");
                    this.emit("path", { d: this.path(count), ...fill, ...FILL });
                    break;
                }
                case 4: { // draw lines
                    const count = r.varUInt() + 1;
                    const stroke = this.paint(this.style(kind), "stroke");
                    const width = this.lineWidth(r.unit());
                    let d = "";
                    for (let i = 0; i < count; ++i) {
                        const a = r.point(), b = r.point();
                        d += `M${num(a.x)} ${num(a.y)}L${num(b.x)} ${num(b.y)}`;
                    }
                    this.emit("path", { d, ...stroke, "stroke-width": width, ...LINE });
                    break;
                }
                case 5: // draw line loop
                case 6: { // draw line strip
                    const count = r.varUInt() + 1;
                    const stroke = this.paint(this.style(kind), "stroke");
                    const width = this.lineWidth(r.unit());
                    this.emit(index === 5 ? "polygon" : "polyline", { points: this.points(count), ...stroke, "stroke-width": width, ...LINE });
                    break;
                }
                case 7: { // draw line path
                    const count = r.varUInt() + 1;
                    const stroke = this.paint(this.style(kind), "stroke");
                    const width = this.lineWidth(r.unit());
                    this.emit("path", { d: this.path(count), ...stroke, "stroke-width": width, ...LINE });
                    break;
                }
                case 8: // outline fill polygon
                case 9: // outline fill rectangles
                case 10: { // outline fill path
                    const b = r.u8();
                    const count = (b & 0x3F) + 1;
                    const fill = this.paint(this.style(kind), "fill");
                    const stroke = this.paint(this.style((b >>> 6) & 3), "stroke");
                    const width = this.lineWidth(r.unit());
                    const look = { ...fill, ...stroke, "stroke-width": width };
                    if (index === 8) this.emit("polygon", { points: this.points(count), ...look });
                    else if (index === 9) for (let i = 0; i < count; ++i) this.emit("rect", { ...this.rect(), ...look });
                    else this.emit("path", { d: this.path(count), ...look });
                    break;
                }
                case 11: // text hint: metadata only, has no effect on the image
                    this.textHint();
                    break;
            }
        }
    }

    convert() {
        const r = this.r;
        if (r.u8() !== MAGIC0 || r.u8() !== MAGIC1) throw new Error("TinyVG: not a TinyVG file");
        const version = r.u8();
        if (version !== 1) throw new Error(`TinyVG: version ${version} is not supported`);
        const flags = r.u8();
        r.scale = flags & 0x0F;
        r.colorEncoding = (flags >>> 4) & 3;
        r.range = (flags >>> 6) & 3;
        if (r.range === 3) throw new Error("TinyVG: invalid coordinate range");
        if (r.colorEncoding === 3) throw new Error("TinyVG: custom color encodings are not supported");
        const width = r.dimension();
        const height = r.dimension();
        const colorCount = r.varUInt();
        if (colorCount === 0) throw new Error("TinyVG: the color table is empty");
        for (let i = 0; i < colorCount; ++i) this.colors.push(r.color());
        this.commandsLoop();
        if (r.pos < r.view.byteLength) this.warn(`${r.view.byteLength - r.pos} bytes after the end of the document were ignored`);

        const root = attrs({
            xmlns: "http://www.w3.org/2000/svg",
            width: num(width),
            height: num(height),
            viewBox: `0 0 ${num(width)} ${num(height)}`,
            "fill-rule": "evenodd",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
        });
        const defs = this.defs.length ? `<defs>\n${this.defs.join("\n")}\n</defs>\n` : "";
        const svg = `<svg${root}>\n${defs}${this.body.join("\n")}\n</svg>\n`;
        return {
            svg,
            width,
            height,
            warnings: this.warnings,
            info: {
                scale: r.scale,
                colorEncoding: COLOR_ENCODINGS[r.colorEncoding],
                coordinateRange: COORD_RANGES[r.range],
                colors: colorCount,
                commands: { ...this.commands },
            },
        };
    }
}

/**
 * Converts a TinyVG document (ArrayBuffer or typed array) to SVG markup.
 * Throws an Error if the data isn't a valid TinyVG v1 file.
 */
export const tvgToSvg = (data) => new Converter(toBuffer(data)).convert();
