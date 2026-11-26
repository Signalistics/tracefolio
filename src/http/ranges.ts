// HTTP: serves a file from disk with single byte-range support, so video seeks. The body is a
// slice of the file, which Bun streams; nothing is read into memory.
import { errorResponse } from "./errors";

type Span = { start: number; end: number }; // inclusive

const RANGE = /^bytes=(\d*)-(\d*)$/;

// The span a Range header asks for, "all" when it is absent or lists several ranges (sending the
// whole file is always allowed), or null when it cannot be satisfied.
function requestedSpan(header: string | null, size: number): Span | "all" | null {
  if (header === null || header.includes(",")) return "all";
  const m = RANGE.exec(header.trim());
  if (!m) return null;
  const [, first = "", last = ""] = m;
  if (first === "" && last === "") return null;
  if (first === "") {
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (start >= size || (last !== "" && Number(last) < start)) return null;
  return { start, end };
}

export function serveBlob(req: Request, path: string, type: string): Response {
  const file = Bun.file(path);
  const size = file.size;
  const span = requestedSpan(req.headers.get("range"), size);
  if (span === null) {
    return errorResponse(416, "range_not_satisfiable", `the file is ${size} bytes; ask for one range inside it`, {
      "Content-Range": `bytes */${size}`,
      "Accept-Ranges": "bytes",
    });
  }
  const headers: Record<string, string> = { "Content-Type": type, "Accept-Ranges": "bytes" };
  if (span === "all") {
    return new Response(file, { status: 200, headers: { ...headers, "Content-Length": String(size) } });
  }
  return new Response(file.slice(span.start, span.end + 1), {
    status: 206,
    headers: {
      ...headers,
      "Content-Range": `bytes ${span.start}-${span.end}/${size}`,
      "Content-Length": String(span.end - span.start + 1),
    },
  });
}
