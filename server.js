const http = require("http");
const { spawn } = require("child_process");
const { WebSocketServer } = require("ws");
const ffmpegPath = require("ffmpeg-static");

const MP3_URL =
  "https://raw.githubusercontent.com/Himnishsop/esp32-panel/main/Swah.mp3";

const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("OK");
});

const wss = new WebSocketServer({ server });

function streamGithubMp3ToWs(ws, mp3Url = MP3_URL) {
  // Decode MP3 -> 16 kHz, mono, 16-bit signed little-endian PCM on stdout
  const ff = spawn(
    ffmpegPath,
    [
      "-loglevel",
      "error",
      "-i",
      mp3Url,
      "-f",
      "s16le",
      "-ac",
      "1",
      "-ar",
      "16000",
      "pipe:1",
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  // 1024 bytes = 512 samples = ~32 ms of audio at 16 kHz mono 16-bit
  const CHUNK_SIZE = 1024;
  let pending = Buffer.alloc(0);
  let timer = null;

  function pumpNextChunk() {
    if (ws.readyState !== ws.OPEN) {
      ff.kill("SIGKILL");
      return;
    }

    if (pending.length >= CHUNK_SIZE) {
      const chunk = pending.subarray(0, CHUNK_SIZE);
      pending = pending.subarray(CHUNK_SIZE);

      ws.send(chunk, { binary: true }, () => {
        if (ws.readyState === ws.OPEN) {
          timer = setTimeout(pumpNextChunk, 28);
        }
      });
    } else {
      timer = setTimeout(pumpNextChunk, 15);
    }
  }

  ff.stdout.on("data", (data) => {
    pending = Buffer.concat([pending, data]);
  });

  ff.stderr.on("data", (err) => {
    console.error("ffmpeg:", err.toString());
  });

  ff.on("close", () => {
    const flushInterval = setInterval(() => {
      if (ws.readyState !== ws.OPEN) {
        clearInterval(flushInterval);
        if (timer) clearTimeout(timer);
        return;
      }
      if (pending.length === 0) {
        clearInterval(flushInterval);
        if (timer) clearTimeout(timer);
        ws.send(JSON.stringify({ type: "done" }));
      }
    }, 30);
  });

  ws.on("close", () => {
    if (timer) clearTimeout(timer);
    ff.kill("SIGKILL");
  });

  pumpNextChunk();
}

wss.on("connection", (ws) => {
  console.log("ESP32 connected");

  ws.on("message", (rawMsg) => {
    try {
      const msg = JSON.parse(rawMsg.toString());
      if (msg.type === "ready" || msg.type === "play") {
        streamGithubMp3ToWs(ws, msg.url || MP3_URL);
      }
    } catch (_) {
      // Ignore non-JSON messages
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Listening on ${PORT}`);
});
