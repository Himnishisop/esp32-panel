const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;
const SAMPLE_RATE = 16000; // 16 kHz, 16-bit signed PCM, mono

// Generates a 0.6s rising two-note sound effect with smooth fade-in/out
function createSoundEffectPcm() {
  const durationSec = 0.6;
  const numSamples = Math.floor(SAMPLE_RATE * durationSec);
  const pcmBuffer = Buffer.alloc(numSamples * 2); // 2 bytes per 16-bit sample

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;

    // Two-step rising pitch effect + random subtle sparkle
    const baseFreq = t < 0.3 ? 520 : 780;
    const pitchSweep = baseFreq + t * 240;
    const jitter = (Math.random() - 0.5) * 0.04;

    // Smooth envelope to avoid clicks/pops at start and end
    const fadeIn = Math.min(1, i / (SAMPLE_RATE * 0.02));
    const fadeOut = Math.min(1, (numSamples - i) / (SAMPLE_RATE * 0.04));
    const env = fadeIn * fadeOut;

    const sampleFloat =
      (Math.sin(2 * Math.PI * pitchSweep * t) * 0.45 + jitter) * env;
    const clamped = Math.max(-1, Math.min(1, sampleFloat));
    const int16 = Math.round(clamped * 32767);

    pcmBuffer.writeInt16LE(int16, i * 2);
  }

  return pcmBuffer;
}

const sfxBuffer = createSoundEffectPcm();

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("OK - BOMBEAT PCM Stream Server\n");
});

const wss = new WebSocket.Server({ server });

function streamSoundEffect(ws) {
  const chunkSize = 1024; // bytes per frame
  const chunkDelayMs = Math.floor(((chunkSize / 2) / SAMPLE_RATE) * 1000); // ~32ms
  let offset = 0;

  const timer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) {
      clearInterval(timer);
      return;
    }

    if (offset >= sfxBuffer.length) {
      clearInterval(timer);
      ws.send(JSON.stringify({ type: "END_AUDIO" }));
      return;
    }

    const slice = sfxBuffer.subarray(offset, offset + chunkSize);
    ws.send(slice, { binary: true });
    offset += chunkSize;
  }, chunkDelayMs);
}

wss.on("connection", (ws) => {
  console.log("Client connected, streaming sound effect...");
  streamSoundEffect(ws);

  ws.on("message", (msg) => {
    const cmd = msg.toString().trim().toUpperCase();
    if (cmd === "PLAY") {
      streamSoundEffect(ws);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
