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

function sendJson(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function streamGithubMp3ToWs(ws, mp3Url = MP3_URL) {
  if (!ffmpegPath) {
    console.error("ffmpeg-static binary path missing");
    sendJson(ws, { type: "error", message: "ffmpeg-static binary missing" });
    return;
  }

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

  const CHUNK_SIZE = 1024;
  let pending = Buffer.alloc(0);
  let stderrText = "";
  let totalBytesSent = 0;
  let ffExited = false;
  let ffExitCode = 0;
  let timer = null;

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
          `ffmpeg exited with code ${ffExitCode} and sent 0 PCM bytes (check MP3_URL: ${mp3Url})`;
        console.error("Stream failed:", reason);
        sendJson(ws, { type: "error", message: reason });
      } else {
        sendJson(ws, { type: "done", bytesSent: totalBytesSent });
      }
    }
  }, 30);

  function pumpNextChunk() {
    if (ws.readyState !== ws.OPEN) {
      ff.kill("SIGKILL");
      return;
    }

    if (pending.length >= CHUNK_SIZE) {
      const chunk = pending.subarray(0, CHUNK_SIZE);
      pending = pending.subarray(CHUNK_SIZE);

      ws.send(chunk, { binary: true }, (err) => {
        if (err) {
          console.error("ws.send error:", err.message);
          return;
        }
        totalBytesSent += chunk.length;
        if (ws.readyState === ws.OPEN) {
          timer = setTimeout(pumpNextChunk, 28);
        }
      });
    } else if (!ffExited) {
      timer = setTimeout(pumpNextChunk, 15);
    }
  }

  ws.on("close", () => {
    clearInterval(finishInterval);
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
