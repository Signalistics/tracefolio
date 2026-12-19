// Design artboard and design-system token schemas, contrast helper, and CSS exporter.
import { isObject } from "../../values";
import { bad, CSS_TOKEN_RE, normalizeHex6, optFinite, optHex, optStr, reqFinite } from "./common";

// ---- design (artboard mockups & wireframes) ----

export const DESIGN_ELEMENT_KINDS = ["rect", "text", "button", "input", "badge", "card", "divider", "circle"] as const;
export type DesignElementKind = (typeof DESIGN_ELEMENT_KINDS)[number];

export type DesignElement = {
  kind: DesignElementKind;
  x: number;
  y: number;
  w: number;
  h: number;
  label?: string;
  body?: string;
  fill?: string;
  stroke?: string;
  color?: string;
  radius?: number;
  fontSize?: number;
  fontWeight?: number;
  opacity?: number;
};

export type DesignArtboard = {
  name: string;
  width: number;
  height: number;
  background?: string;
  elements: DesignElement[];
};

export type DesignData = {
  subtitle?: string;
  artboards: DesignArtboard[];
};


export function parseDesignData(raw: unknown): DesignData {
  if (!isObject(raw)) bad('design data must be an object with an "artboards" array');
  const subtitle = optStr(raw.subtitle, "subtitle", 400);
  if (!Array.isArray(raw.artboards) || raw.artboards.length === 0 || raw.artboards.length > 32) {
    bad("artboards must be an array of 1-32 artboard objects");
  }
  const artboards: DesignArtboard[] = raw.artboards.map((board, bi) => {
    if (!isObject(board) || typeof board.name !== "string" || board.name.trim() === "") {
      bad(`artboard ${bi + 1} needs a non-empty name`);
    }
    const width = Math.round(reqFinite(board.width ?? 1200, `artboard ${bi + 1}.width`, 120, 3840));
    const height = Math.round(reqFinite(board.height ?? 760, `artboard ${bi + 1}.height`, 120, 3840));
    const background = optHex(board.background, `artboard ${bi + 1}.background`);
    if (!Array.isArray(board.elements) || board.elements.length > 400) {
      bad(`artboard ${bi + 1}.elements must be an array of at most 400 elements`);
    }
    const elements: DesignElement[] = board.elements.map((el, ei) => {
      if (!isObject(el) || typeof el.kind !== "string" || !(DESIGN_ELEMENT_KINDS as readonly string[]).includes(el.kind)) {
        bad(`artboard ${bi + 1}.elements[${ei}] needs kind (${DESIGN_ELEMENT_KINDS.join("|")})`);
      }
      const prefix = `artboard ${bi + 1}.elements[${ei}]`;
      const out: DesignElement = {
        kind: el.kind as DesignElementKind,
        x: Math.round(reqFinite(el.x, `${prefix}.x`, -4000, 8000)),
        y: Math.round(reqFinite(el.y, `${prefix}.y`, -4000, 8000)),
        w: Math.round(reqFinite(el.w, `${prefix}.w`, 1, 8000)),
        h: Math.round(reqFinite(el.h, `${prefix}.h`, 1, 8000)),
      };
      const label = optStr(el.label, `${prefix}.label`, 500);
      if (label !== undefined) out.label = label;
      const body = optStr(el.body, `${prefix}.body`, 1500);
      if (body !== undefined) out.body = body;
      const fill = optHex(el.fill, `${prefix}.fill`);
      if (fill !== undefined) out.fill = fill;
      const stroke = optHex(el.stroke, `${prefix}.stroke`);
      if (stroke !== undefined) out.stroke = stroke;
      const color = optHex(el.color, `${prefix}.color`);
      if (color !== undefined) out.color = color;
      const radius = optFinite(el.radius, `${prefix}.radius`, 0, 200);
      if (radius !== undefined) out.radius = Math.round(radius);
      const fontSize = optFinite(el.fontSize, `${prefix}.fontSize`, 8, 120);
      if (fontSize !== undefined) out.fontSize = Math.round(fontSize);
      const fontWeight = optFinite(el.fontWeight, `${prefix}.fontWeight`, 100, 900);
      if (fontWeight !== undefined) out.fontWeight = Math.round(fontWeight);
      const opacity = optFinite(el.opacity, `${prefix}.opacity`, 0, 1);
      if (opacity !== undefined) out.opacity = opacity;
      return out;
    });
    return {
      name: board.name.trim().slice(0, 120),
      width,
      height,
      ...(background !== undefined ? { background } : {}),
      elements,
    };
  });
  return {
    ...(subtitle !== undefined ? { subtitle } : {}),
    artboards,
  };
}

// ---- design-system (tokens, WCAG contrast, typography, spacing, components) ----

export type DesignColorToken = {
  name: string;
  token: string;
  hex: string;
  role?: string;
};

export type DesignTypeToken = {
  name: string;
  token?: string;
  size: number;
  weight?: number;
  lineHeight?: number;
  family?: string;
  sample?: string;
};

export type DesignScaleToken = {
  name: string;
  token?: string;
  px: number;
};

export const COMPONENT_TONES = ["primary", "secondary", "ghost", "danger"] as const;
export type ComponentTone = (typeof COMPONENT_TONES)[number];

export type DesignComponentVariant = {
  label: string;
  tone?: ComponentTone;
  disabled?: boolean;
};

export type DesignComponentSpec = {
  name: string;
  description?: string;
  variants: DesignComponentVariant[];
};

export type DesignSystemData = {
  subtitle?: string;
  colors: DesignColorToken[];
  typography: DesignTypeToken[];
  spacing: DesignScaleToken[];
  radii: DesignScaleToken[];
  components: DesignComponentSpec[];
};

function normalizeCssToken(raw: unknown, field: string): string {
  if (typeof raw !== "string") bad(`${field} must be a CSS token string like --color-accent`);
  const withPrefix = raw.startsWith("--") ? raw.toLowerCase() : `--${raw.toLowerCase()}`;
  if (!CSS_TOKEN_RE.test(withPrefix)) {
    bad(`${field} must match --[a-z0-9][a-z0-9-]{0,63}, got ${JSON.stringify(raw)}`);
  }
  return withPrefix;
}

export function parseDesignSystemData(raw: unknown): DesignSystemData {
  if (!isObject(raw)) bad("design-system data must be a JSON object");
  const subtitle = optStr(raw.subtitle, "subtitle", 400);

  const colors: DesignColorToken[] = [];
  if (raw.colors !== undefined) {
    if (!Array.isArray(raw.colors) || raw.colors.length > 120) bad("colors must be an array of at most 120 items");
    for (const [i, c] of raw.colors.entries()) {
      if (!isObject(c) || typeof c.name !== "string" || c.name.trim() === "" || typeof c.hex !== "string") {
        bad(`colors[${i}] needs name, token, and hex`);
      }
      const token = normalizeCssToken(c.token ?? `color-${c.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || i + 1}`, `colors[${i}].token`);
      const hex = normalizeHex6(c.hex, `colors[${i}].hex`);
      const role = optStr(c.role, `colors[${i}].role`, 160);
      colors.push({ name: c.name.trim().slice(0, 80), token, hex, ...(role !== undefined ? { role } : {}) });
    }
  }

  const typography: DesignTypeToken[] = [];
  if (raw.typography !== undefined) {
    if (!Array.isArray(raw.typography) || raw.typography.length > 48) bad("typography must be an array of at most 48 items");
    for (const [i, t] of raw.typography.entries()) {
      if (!isObject(t) || typeof t.name !== "string" || t.name.trim() === "") {
        bad(`typography[${i}] needs name and numeric size`);
      }
      const size = Math.round(reqFinite(t.size, `typography[${i}].size`, 8, 160));
      const token = t.token !== undefined ? normalizeCssToken(t.token, `typography[${i}].token`) : undefined;
      const weight = optFinite(t.weight, `typography[${i}].weight`, 100, 900);
      const lineHeight = optFinite(t.lineHeight, `typography[${i}].lineHeight`, 0.8, 3);
      const family = optStr(t.family, `typography[${i}].family`, 120);
      const sample = optStr(t.sample, `typography[${i}].sample`, 240);
      typography.push({
        name: t.name.trim().slice(0, 80),
        ...(token !== undefined ? { token } : {}),
        size,
        ...(weight !== undefined ? { weight: Math.round(weight) } : {}),
        ...(lineHeight !== undefined ? { lineHeight: Math.round(lineHeight * 100) / 100 } : {}),
        ...(family !== undefined ? { family } : {}),
        ...(sample !== undefined ? { sample } : {}),
      });
    }
  }

  const parseScale = (arr: unknown, field: string, maxPx: number): DesignScaleToken[] => {
    if (arr === undefined) return [];
    if (!Array.isArray(arr) || arr.length > 48) bad(`${field} must be an array of at most 48 items`);
    return arr.map((item, i) => {
      if (!isObject(item) || typeof item.name !== "string" || item.name.trim() === "") {
        bad(`${field}[${i}] needs name and numeric px`);
      }
      const px = Math.round(reqFinite(item.px, `${field}[${i}].px`, 0, maxPx));
      const token = item.token !== undefined ? normalizeCssToken(item.token, `${field}[${i}].token`) : undefined;
      return { name: item.name.trim().slice(0, 80), ...(token !== undefined ? { token } : {}), px };
    });
  };

  const spacing = parseScale(raw.spacing, "spacing", 512);
  const radii = parseScale(raw.radii, "radii", 9999);

  const components: DesignComponentSpec[] = [];
  if (raw.components !== undefined) {
    if (!Array.isArray(raw.components) || raw.components.length > 32) bad("components must be an array of at most 32 items");
    for (const [i, comp] of raw.components.entries()) {
      if (!isObject(comp) || typeof comp.name !== "string" || comp.name.trim() === "" || !Array.isArray(comp.variants) || comp.variants.length === 0 || comp.variants.length > 24) {
        bad(`components[${i}] needs name and 1-24 variants`);
      }
      const description = optStr(comp.description, `components[${i}].description`, 300);
      const variants: DesignComponentVariant[] = comp.variants.map((v, vi) => {
        if (!isObject(v) || typeof v.label !== "string" || v.label.trim() === "") {
          bad(`components[${i}].variants[${vi}] needs a non-empty label`);
        }
        let tone: ComponentTone | undefined;
        if (v.tone !== undefined) {
          if (typeof v.tone !== "string" || !(COMPONENT_TONES as readonly string[]).includes(v.tone)) {
            bad(`components[${i}].variants[${vi}].tone must be one of ${COMPONENT_TONES.join(", ")}`);
          }
          tone = v.tone as ComponentTone;
        }
        const disabled = v.disabled === undefined ? undefined : Boolean(v.disabled);
        return {
          label: v.label.trim().slice(0, 80),
          ...(tone !== undefined ? { tone } : {}),
          ...(disabled !== undefined ? { disabled } : {}),
        };
      });
      components.push({
        name: comp.name.trim().slice(0, 80),
        ...(description !== undefined ? { description } : {}),
        variants,
      });
    }
  }

  return {
    ...(subtitle !== undefined ? { subtitle } : {}),
    colors,
    typography,
    spacing,
    radii,
    components,
  };
}

// WCAG 2.1 relative luminance and contrast ratio for 6-digit hex colors.
export function contrastRatio(hexA: string, hexB: string): number {
  const lum = (hex: string) => {
    const clean = hex.replace(/^#/, "");
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const l1 = lum(hexA);
  const l2 = lum(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

// Generates a safe, clean CSS custom-property stylesheet from a validated DesignSystemData.
export function designSystemToCss(title: string, data: DesignSystemData): string {
  const safeComment = title.replace(/\*\//g, "* /").replace(/[\r\n]+/g, " ");
  const lines: string[] = [`/* ${safeComment} — Design System Tokens */`, ":root {"];
  if (data.colors.length > 0) {
    lines.push("  /* Colors */");
    for (const c of data.colors) {
      lines.push(`  ${c.token}: ${c.hex};`);
    }
  }
  if (data.typography.length > 0) {
    const withTok = data.typography.filter((t) => t.token);
    if (withTok.length > 0) {
      lines.push("  /* Typography */");
      for (const t of withTok) {
        lines.push(`  ${t.token}: ${t.size}px;`);
      }
    }
  }
  if (data.spacing.length > 0) {
    const withTok = data.spacing.filter((s) => s.token);
    if (withTok.length > 0) {
      lines.push("  /* Spacing */");
      for (const s of withTok) {
        lines.push(`  ${s.token}: ${s.px}px;`);
      }
    }
  }
  if (data.radii.length > 0) {
    const withTok = data.radii.filter((r) => r.token);
    if (withTok.length > 0) {
      lines.push("  /* Radii */");
      for (const r of withTok) {
        lines.push(`  ${r.token}: ${r.px}px;`);
      }
    }
  }
  lines.push("}");
  return lines.join("\n") + "\n";
}

