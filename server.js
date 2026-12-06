const express = require("express");
const { execFile, spawn } = require("child_process");

const app = express();
const PORT = process.env.PORT || 3000;

let currentSourceUrl = null;
let currentQuery = null;

// Allow cross-origin requests (e.g. from GitHub Pages)
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

// Log every request so you see traffic in Render logs
app.use((req, res, next) => {
  console.log(`[REQ] ${new Date().toISOString()} ${req.method} ${req.originalUrl} origin=${req.headers.origin || "none"}`);
  next();
});

function resolveTrackUrl(query) {
  return new Promise((resolve, reject) => {
    console.log(`[YT-DLP] Resolving query: "${query}"`);
    execFile(
      "yt-dlp",
      [
        "--js-runtimes",
        "node",
        "--cookies",
        "cookies.txt",
        "-f",
        "bestaudio",
        "--no-playlist",
        "-g",
        `ytsearch1:${query}`
      ],
      { timeout: 30000 },
      (err, stdout, stderr) => {
        if (stderr) {
          console.error(`[YT-DLP STDERR] ${stderr.trim()}`);
        }
        if (err) {
          console.error(`[YT-DLP ERROR] code=${err.code} signal=${err.signal} msg=${err.message}`);
          return reject(new Error(stderr || err.message));
        }
        const directUrl = stdout.trim().split(/\r?\n/)[0];
        if (!directUrl) {
          console.error(`[YT-DLP EMPTY] stdout was empty for query: "${query}"`);
          return reject(new Error("No stream URL returned"));
        }
        console.log(`[YT-DLP OK] Resolved URL length=${directUrl.length}`);
        resolve(directUrl);
      }
    );
  });
}

app.get("/", (_req, res) => {
  res.json({ ok: true, service: "esp32-audio-relay", currentQuery });
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, currentQuery });
});

app.get("/play", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) {
    console.warn("[PLAY 400] Missing ?q= parameter");
    return res.status(400).json({ error: "Missing ?q= query parameter" });
  }

  try {
    const resolved = await resolveTrackUrl(q);
    currentSourceUrl = resolved;
    currentQuery = q;
    console.log(`[PLAY 200] Ready to stream: "${q}"`);
    res.json({ status: "playing_ready", query: q });
  } catch (err) {
    console.error(`[PLAY 500] Failed for "${q}":`, err.message);
    res.status(500).json({ error: "Failed to resolve track", details: err.message });
  }
});

app.get("/stream", (req, res) => {
  if (!currentSourceUrl) {
    console.warn("[STREAM 404] Requested before /play");
    return res.status(404).send("No track selected. Call /play?q=... first.");
  }

  console.log(`[STREAM START] Streaming query="${currentQuery}"`);

  res.writeHead(200, {
    "Content-Type": "audio/mpeg",
    "Transfer-Encoding": "chunked",
    "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive"
  });

  const ffmpeg = spawn("ffmpeg", [
    "-re",
    "-i",
    currentSourceUrl,
    "-vn",
    "-ar",
    "44100",
    "-ac",
    "2",
    "-b:a",
    "128k",
    "-f",
    "mp3",
    "pipe:1"
  ]);

  ffmpeg.stdout.pipe(res);

  ffmpeg.stderr.on("data", (chunk) => {
    const text = chunk.toString().trim();
    if (text && /error|failed|invalid|not found|403|404/i.test(text)) {
      console.error(`[FFMPEG STDERR] ${text}`);
    }
  });

  const cleanup = (reason) => {
    if (!ffmpeg.killed) {
      console.log(`[FFMPEG KILL] reason=${reason}`);
      ffmpeg.kill("SIGKILL");
    }
  };

  req.on("close", () => cleanup("client closed connection"));
  ffmpeg.on("close", (code, signal) => {
    console.log(`[FFMPEG EXIT] code=${code} signal=${signal}`);
    if (!res.writableEnded) {
      res.end();
    }
  });
  ffmpeg.on("error", (err) => {
    console.error(`[FFMPEG SPAWN ERROR] ${err.message}`);
    cleanup("spawn error");
    if (!res.headersSent) {
      res.status(500).send("FFmpeg failed to start");
    }
  });
});

// Catch unhandled errors so they always print in Render logs
process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT EXCEPTION]", err);
});

process.on("unhandledRejection", (reason) => {
  console.error("[UNHANDLED REJECTION]", reason);
});

app.listen(PORT, () => {
  console.log(`[BOOT] Audio relay server listening on port ${PORT}`);
});
