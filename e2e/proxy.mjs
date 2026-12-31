// Local stand-in for web/nginx.conf: serves the built SPA and forwards
// /api/v2 + /socket.io (incl. WebSocket upgrade) to the backend on :3002.
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";

const root = process.argv[2];
if (!root) { console.error("usage: node proxy.mjs <excalidraw-app/build dir>"); process.exit(1); }
const PORT = 8099;
const BACKEND = { host: "127.0.0.1", port: 3002 };
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json", ".wasm": "application/wasm" };

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, "http://x").pathname;
  if (pathname === "/.auth/logout") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end("<!doctype html><title>Signed out</title><h1>Signed out</h1>");
    return;
  }
  if (req.url.startsWith("/api/v2/") || req.url.startsWith("/socket.io/")) {
    const p = http.request({ ...BACKEND, method: req.method, path: req.url, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    p.on("error", () => { res.writeHead(502); res.end(); });
    return req.pipe(p);
  }
  let file = path.join(root, decodeURIComponent(pathname));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, "index.html");
  res.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});

server.on("upgrade", (req, socket, head) => {
  const upstream = net.connect(BACKEND.port, BACKEND.host, () => {
    upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n` +
      Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join("\r\n") + "\r\n\r\n");
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});

server.listen(PORT, () => console.log(`proxy on http://localhost:${PORT}`));
