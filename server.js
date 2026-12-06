const express = require("express");
const { execFile, spawn } = require("child_process");

const app = express();
const PORT = process.env.PORT || 3000;

let currentSourceUrl = null;
let currentQuery = null;

function resolveTrackUrl(query) {
  return new Promise((resolve, reject) => {
    execFile(
      "yt-dlp",
      ["-f", "bestaudio", "--no-playlist", "-g", `ytsearch1:${query}`],
      { timeout: 25000 },
      (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(stderr || err.message));
        }
        const directUrl = stdout.trim().split(/\r?\n/)[0];
        if (!directUrl) {
          return reject(new Error("No stream URL returned"));
        }
        resolve(directUrl);
      }
    );
  });
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, currentQuery });
});

app.get("/play", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) {
    return res.status(400).json({ error: "Missing ?q= query parameter" });
  }
  try {
    const resolved = await resolveTrackUrl(q);
    currentSourceUrl = resolved;
    currentQuery = q;
    res.json({ status: "playing_ready", query: q });
  } catch (err) {
    res.status(500).json({ error: "Failed to resolve track", details: err.message });
  }
});

app.get("/stream", (req, res) => {
  if (!currentSourceUrl) {
    return res.status(404).send("No track selected. Call /play?q=... first.");
  }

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

  ffmpeg.stderr.on("data", () => {
    // Keep stderr drained so the child process buffer never blocks
  });

  const cleanup = () => {
    if (!ffmpeg.killed) {
      ffmpeg.kill("SIGKILL");
    }
  };

  req.on("close", cleanup);
  ffmpeg.on("close", () => {
    if (!res.writableEnded) {
      res.end();
    }
  });
  ffmpeg.on("error", cleanup);
});

app.listen(PORT, () => {
  console.log(`Audio relay running on port ${PORT}`);
});
