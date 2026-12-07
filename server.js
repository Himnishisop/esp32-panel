const fs = require("fs");
const path = require("path");
const http = require("http");
const { Readable } = require("stream");
const { spawn } = require("child_process");
const { WebSocketServer } = require("ws");
const ffmpegPath = require("ffmpeg-static");

const LOCAL_MP3_PATH = path.join(__dirname, "Swah.mp3");
const MP3_URL =
  "https://raw.githubusercontent.com/Himnishsop/esp32-panel/main/Swah.mp3";

const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("OK");
});

const wss = new WebSocketServer({ server });

function sendJson(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

async function getMp3InputStream(mp3Url) {
  if (fs.existsSync(LOCAL_MP3_PATH)) {
    const stat = fs.statSync(LOCAL_MP3_PATH);
    console.log(`Using local Swah.mp3 (${stat.size} bytes)`);
    return fs.createReadStream(LOCAL_MP3_PATH);
  }

  const audioResp = await fetch(mp3Url, {
    headers: { "User-Agent": "esp32-panel-streamer" },
  });
  if (!audioResp.ok || !audioResp.body) {
    throw new Error(`HTTP ${audioResp.status} fetching ${mp3Url}`);
  }
  return Readable.fromWeb(audioResp.body);
}

async function streamGithubMp3ToWs(ws, mp3Url = MP3_URL) {
  if (!ffmpegPath) {
    console.error("ffmpeg-static binary path missing");
    sendJson(ws, { type: "error", message: "ffmpeg-static binary missing" });
    return;
  }

  let inputStream;
  try {
    inputStream = await getMp3InputStream(mp3Url);
  } catch (err) {
    console.error("MP3 input error:", err.message);
    sendJson(ws, { type: "error", message: err.message });
    return;
  }

  // Output 16 kHz, mono, signed 16-bit little-endian PCM
  // 16000 samples/sec * 2 bytes = 32000 bytes/sec -> 2048 bytes = 64 ms of audio
  const ff = spawn(
    ffmpegPath,
    [
      "-loglevel",
      "warning",
      "-i",
      "pipe:0",
      "-af",
      "highpass=f=80,lowpass=f=7200",
      "-f",
      "s16le",
      "-ac",
      "1",
      "-ar",
      "16000",
      "pipe:1",
    ],
    { stdio: ["pipe", "pipe", "pipe"] }
  );

  const CHUNK_SIZE = 2048;
  const BYTES_PER_SEC = 32000;
  let pending = Buffer.alloc(0);
  let stderrText = "";
  let totalBytesSent = 0;
  let ffExited = false;
  let ffExitCode = 0;
  let timer = null;
  const streamStartMs = Date.now();

  ff.stdin.on("error", (err) => {
    console.error("ffmpeg stdin error:", err.message);
  });

  inputStream.on("error", (err) => {
    console.error("Input stream error:", err.message);
    sendJson(ws, { type: "error", message: `input stream error: ${err.message}` });
    ff.kill("SIGKILL");
  });

  inputStream.pipe(ff.stdin);

  ff.on("error", (err) => {
    console.error("Failed to spawn ffmpeg:", err.message);
    sendJson(ws, { type: "error", message: `spawn error: ${err.message}` });
  });

  ff.stderr.on("data", (data) => {
    const msg = data.toString();
    stderrText += msg;
    console.error("ffmpeg stderr:", msg.trim());
  });

  ff.stdout.on("data", (data) => {
    pending = Buffer.concat([pending, data]);
  });

  ff.on("close", (code) => {
    ffExited = true;
    ffExitCode = code ?? 1;
    console.log(`ffmpeg closed with code ${ffExitCode}, totalBytesSent=${totalBytesSent}`);
  });

  const finishInterval = setInterval(() => {
    if (ws.readyState !== ws.OPEN) {
      clearInterval(finishInterval);
      if (timer) clearTimeout(timer);
      ff.kill("SIGKILL");
      return;
    }

    if (ffExited && pending.length === 0) {
      clearInterval(finishInterval);
      if (timer) clearTimeout(timer);

      if (ffExitCode !== 0 || totalBytesSent === 0) {
        const reason =
          stderrText.trim() ||
          `ffmpeg exited with code ${ffExitCode} and sent 0 PCM bytes`;
        console.error("Stream failed:", reason);
        sendJson(ws, { type: "error", message: reason });
      } else {
        sendJson(ws, { type: "done", bytesSent: totalBytesSent });
      }
    }
  }, 30);

  // Clock-locked pacing: never send faster than real-time audio consumption + small 160ms prebuffer
  function pumpNextChunk() {
    if (ws.readyState !== ws.OPEN) {
      ff.kill("SIGKILL");
      return;
    }

    const elapsedSec = (Date.now() - streamStartMs) / 1000;
    const allowedBytes = Math.floor((elapsedSec + 0.16) * BYTES_PER_SEC);

    if (pending.length >= CHUNK_SIZE && totalBytesSent < allowedBytes) {
      if (ws.bufferedAmount > 65536) {
        timer = setTimeout(pumpNextChunk, 20);
        return;
      }

      const chunk = pending.subarray(0, CHUNK_SIZE);
      pending = pending.subarray(CHUNK_SIZE);

      ws.send(chunk, { binary: true }, (err) => {
        if (err) {
          console.error("ws.send error:", err.message);
          return;
        }
        totalBytesSent += chunk.length;
        if (ws.readyState === ws.OPEN) {
          timer = setTimeout(pumpNextChunk, 20);
        }
      });
    } else if (!ffExited || pending.length > 0) {
      timer = setTimeout(pumpNextChunk, 15);
    }
  }

  ws.on("close", () => {
    clearInterval(finishInterval);
    if (timer) clearTimeout(timer);
    inputStream.destroy();
    ff.kill("SIGKILL");
  });

  pumpNextChunk();
}

wss.on("connection", (ws) => {
  console.log("ESP32 connected");

  const pingTimer = setInterval(() => {
    if (ws.readyState === ws.OPEN) {
      ws.ping();
    }
  }, 20000);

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

  ws.on("close", () => {
    clearInterval(pingTimer);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Listening on ${PORT}`);
});
