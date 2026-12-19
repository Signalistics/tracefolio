// Starter templates for newly created built-in structured artifacts.
import type { TypedArtifactKind } from "./common";
import type { DashboardData } from "./dashboard";
import type { DesignData, DesignSystemData } from "./design";
import type { DocsData } from "./docs";
import type { SlidesData } from "./slides";
import type { SpreadsheetData } from "./spreadsheet";

// ---- starter templates (when user creates a blank typed artifact from Gallery or CLI) ----

export function defaultTypedData(
  kind: TypedArtifactKind,
  title: string,
): DocsData | SlidesData | SpreadsheetData | DashboardData | DesignData | DesignSystemData {
  switch (kind) {
    case "docs":
      return {
        markdown: `# ${title}\n\nWrite in Markdown, then click **Edit** (for editors) to update this document and publish a new version.\n\n## Overview\n\n- Share this page with teammates for inline comments and threads.\n- Export cleanly to **Word (.docx)**, **PDF**, or **Markdown** from the top bar.\n\n## Key Points\n\n| Area | Owner | Status |\n|---|---|---|\n| Scope | Team | Draft |\n| Review | Reviewers | Pending |\n`,
      };
    case "slides":
      return {
        theme: "obsidian",
        slides: [
          {
            layout: "title",
            title,
            subtitle: "Created in TraceFolio · Use arrow keys to navigate, G for grid, N for speaker notes",
            notes: "Introduce the topic and outline the key takeaways.",
          },
          {
            layout: "bullets",
            title: "Agenda",
            bullets: [
              "Context & goals",
              "Key metrics and milestones",
              "Next steps and open questions",
            ],
            notes: "Walk through each section briefly.",
          },
          {
            layout: "two-column",
            title: "Comparison",
            left: { heading: "Current State", bullets: ["Manual steps", "Slower feedback loops"] },
            right: { heading: "Target State", bullets: ["Versioned artifacts", "One-click Office & PDF export"] },
          },
        ],
      };
    case "spreadsheet":
      return {
        sheets: [
          {
            name: "Summary",
            columns: [
              { label: "Item", width: 24, format: "text" },
              { label: "Qty", width: 10, format: "number" },
              { label: "Unit Price", width: 14, format: "currency" },
              { label: "Total", width: 14, format: "currency" },
            ],
            rows: [
              ["Item", "Qty", "Unit Price", "Total"],
              ["Design Sprint", 2, 1500, "=B2*C2"],
              ["Engineering", 5, 1200, "=B3*C3"],
              ["QA & Review", 1, 800, "=B4*C4"],
              ["Grand Total", "=SUM(B2:B4)", "", "=SUM(D2:D4)"],
            ],
          },
        ],
      };
    case "dashboard":
      return {
        subtitle: "Live snapshot · Click Export to download Excel, CSV, JSON, or PDF",
        kpis: [
          { label: "Active Users", value: "1,248", delta: "+12.4%", trend: "up", sparkline: [820, 910, 960, 1020, 1130, 1248] },
          { label: "Completion Rate", value: "94.2%", delta: "+2.1%", trend: "up", sparkline: [88, 90, 91, 92, 93, 94.2] },
          { label: "Median Latency", value: "42 ms", delta: "-8 ms", trend: "up", sparkline: [61, 56, 52, 49, 45, 42] },
          { label: "Open Issues", value: 7, delta: "-3", trend: "up", sparkline: [14, 12, 11, 10, 9, 7] },
        ],
        charts: [
          {
            title: "Weekly Activity",
            kind: "bar",
            category: "Usage",
            labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
            series: [{ name: "Sessions", values: [142, 188, 215, 196, 240, 118, 134] }],
          },
          {
            title: "Traffic Mix",
            kind: "donut",
            category: "Usage",
            labels: ["Web", "CLI", "MCP", "API"],
            series: [{ name: "Share", values: [54, 22, 16, 8] }],
            unit: "%",
          },
        ],
        tables: [
          {
            title: "Top Workstreams",
            category: "Operations",
            columns: ["Workstream", "Owner", "Progress", "Status"],
            rows: [
              ["Video Review", "Studio", "100%", "Live"],
              ["Office Exports", "Platform", "85%", "In Progress"],
              ["MCP Broker", "Agents", "100%", "Live"],
            ],
          },
        ],
      };
    case "design":
      return {
        subtitle: "Interactive artboard spec · Toggle 8px grid, switch artboards, or hover elements to inspect coordinates",
        artboards: [
          {
            name: "Desktop · 1200×720",
            width: 1200,
            height: 720,
            background: "#0f141e",
            elements: [
              { kind: "rect", x: 0, y: 0, w: 1200, h: 64, fill: "#161d2b", stroke: "#283349" },
              { kind: "text", x: 32, y: 20, w: 220, h: 28, label: title, color: "#f1f5f9", fontSize: 18, fontWeight: 700 },
              { kind: "badge", x: 960, y: 20, w: 96, h: 26, label: "v1 Spec", fill: "#1e3a5f", color: "#7dd3fc", radius: 999 },
              { kind: "button", x: 1072, y: 16, w: 96, h: 34, label: "Publish", fill: "#38bdf8", color: "#081018", radius: 8 },
              { kind: "text", x: 64, y: 120, w: 640, h: 48, label: "Design faster with versioned artboards", color: "#f8fafc", fontSize: 34, fontWeight: 700 },
              { kind: "text", x: 64, y: 178, w: 620, h: 44, label: "Inspect spacing, pin inline review comments, and export crisp PNG or PDF specs.", color: "#94a3b8", fontSize: 16, fontWeight: 400 },
              { kind: "button", x: 64, y: 244, w: 156, h: 42, label: "Get Started", fill: "#38bdf8", color: "#081018", radius: 8 },
              { kind: "button", x: 234, y: 244, w: 140, h: 42, label: "Inspect Tokens", fill: "#1e293b", stroke: "#334155", color: "#e2e8f0", radius: 8 },
              { kind: "card", x: 64, y: 330, w: 340, h: 280, label: "Zero-Friction Review", body: "Share a single link so teammates can click directly on elements and leave threaded feedback.", fill: "#161d2b", stroke: "#283349", color: "#f1f5f9", radius: 14 },
              { kind: "card", x: 430, y: 330, w: 340, h: 280, label: "Pixel-Accurate Grid", body: "Toggle the 8px alignment overlay and inspect exact coordinates on hover.", fill: "#161d2b", stroke: "#283349", color: "#f1f5f9", radius: 14 },
              { kind: "card", x: 796, y: 330, w: 340, h: 280, label: "Version History", body: "Edit the JSON spec inline to publish clean revisions side by side.", fill: "#161d2b", stroke: "#283349", color: "#f1f5f9", radius: 14 },
            ],
          },
          {
            name: "Mobile · 390×720",
            width: 390,
            height: 720,
            background: "#0f141e",
            elements: [
              { kind: "rect", x: 0, y: 0, w: 390, h: 56, fill: "#161d2b", stroke: "#283349" },
              { kind: "text", x: 20, y: 16, w: 200, h: 24, label: title, color: "#f1f5f9", fontSize: 16, fontWeight: 700 },
              { kind: "button", x: 294, y: 13, w: 76, h: 30, label: "Menu", fill: "#1e293b", stroke: "#334155", color: "#e2e8f0", radius: 6 },
              { kind: "text", x: 20, y: 88, w: 350, h: 68, label: "Mobile Spec View", color: "#f8fafc", fontSize: 26, fontWeight: 700 },
              { kind: "input", x: 20, y: 164, w: 350, h: 42, label: "Search components…", fill: "#161d2b", stroke: "#334155", color: "#94a3b8", radius: 8 },
              { kind: "card", x: 20, y: 226, w: 350, h: 170, label: "Compact Card", body: "Responsive stack sized for 390px viewports with 20px side gutters.", fill: "#161d2b", stroke: "#283349", color: "#f1f5f9", radius: 12 },
              { kind: "button", x: 20, y: 420, w: 350, h: 44, label: "Continue", fill: "#38bdf8", color: "#081018", radius: 10 },
            ],
          },
        ],
      };
    case "design-system":
      return {
        subtitle: "Living token reference · Click any token to copy its CSS variable, or Export → CSS tokens",
        colors: [
          { name: "Canvas", token: "--color-bg", hex: "#0c0e13", role: "Primary page background" },
          { name: "Surface", token: "--color-surface", hex: "#151923", role: "Cards, dialogs, panels" },
          { name: "Border", token: "--color-border", hex: "#2a3142", role: "Hairline separators & outlines" },
          { name: "Ink", token: "--color-text", hex: "#eef2f9", role: "Primary body and headings" },
          { name: "Muted", token: "--color-muted", hex: "#93a0b8", role: "Secondary captions & labels" },
          { name: "Accent", token: "--color-accent", hex: "#38bdf8", role: "Primary actions & focus rings" },
          { name: "Success", token: "--color-success", hex: "#34d399", role: "Positive status & confirmations" },
          { name: "Danger", token: "--color-danger", hex: "#f87171", role: "Destructive actions & errors" },
        ],
        typography: [
          { name: "Display", token: "--text-display", size: 32, weight: 700, lineHeight: 1.2, sample: "Design with verifiable contrast" },
          { name: "Heading", token: "--text-heading", size: 22, weight: 600, lineHeight: 1.3, sample: "Section headings & dialog titles" },
          { name: "Body", token: "--text-body", size: 15, weight: 400, lineHeight: 1.55, sample: "Clear, legible UI copy designed for dense toolbars and long-form reading." },
          { name: "Caption", token: "--text-caption", size: 12, weight: 500, lineHeight: 1.4, sample: "Metadata · Timestamps · Badges" },
        ],
        spacing: [
          { name: "xs", token: "--space-1", px: 4 },
          { name: "sm", token: "--space-2", px: 8 },
          { name: "md", token: "--space-4", px: 16 },
          { name: "lg", token: "--space-6", px: 24 },
          { name: "xl", token: "--space-8", px: 32 },
          { name: "2xl", token: "--space-12", px: 48 },
        ],
        radii: [
          { name: "Sharp", token: "--radius-sm", px: 4 },
          { name: "Control", token: "--radius-md", px: 8 },
          { name: "Card", token: "--radius-lg", px: 12 },
          { name: "Pill", token: "--radius-pill", px: 999 },
        ],
        components: [
          {
            name: "Buttons",
            description: "Primary, secondary, ghost, and destructive actions in default and disabled states.",
            variants: [
              { label: "Primary", tone: "primary" },
              { label: "Secondary", tone: "secondary" },
              { label: "Ghost", tone: "ghost" },
              { label: "Delete", tone: "danger" },
              { label: "Disabled", tone: "primary", disabled: true },
            ],
          },
          {
            name: "Status Pills",
            description: "Compact inline tags for states and counts.",
            variants: [
              { label: "Live", tone: "primary" },
              { label: "Draft", tone: "secondary" },
              { label: "Archived", tone: "ghost" },
              { label: "Blocked", tone: "danger" },
            ],
          },
        ],
      };
  }
}

// Safely serializes JSON for embedding inside a <script> block.
