const express = require("express");
const multer = require("multer");
const cors = require("cors");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { GoogleGenAI } = require("@google/genai");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "15mb" }));
app.use(express.raw({ type: ["audio/*", "application/octet-stream"], limit: "15mb" }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
if (!GEMINI_API_KEY) {
  console.error("ERROR: GEMINI_API_KEY is not set in Render Environment Variables.");
}

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

function extractResponseText(result) {
  if (!result) return "";
  if (typeof result.text === "string") return result.text;
  if (typeof result.text === "function") return result.text();
  const candidatePart = result?.candidates?.[0]?.content?.parts?.[0]?.text;
  return typeof candidatePart === "string" ? candidatePart : "";
}

function writeToneWavFallback(outWavPath, durationSec = 0.5, freq = 520) {
  const sampleRate = 8000;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34); // 8-bit unsigned WAV
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const env = Math.sin((Math.PI * i) / numSamples);
    const val = Math.round(128 + 60 * env * Math.sin((2 * Math.PI * freq * i) / sampleRate));
    buf.writeUInt8(Math.max(0, Math.min(255, val)), 44 + i);
  }

  fs.writeFileSync(outWavPath, buf);
}

function runPyttsx(text, outWavPath) {
  return new Promise((resolve) => {
    const scriptPath = path.join(__dirname, "tts.py");
    if (!fs.existsSync(scriptPath)) {
      writeToneWavFallback(outWavPath);
      return resolve(outWavPath);
    }

    const pythonCmd = process.platform === "win32" ? "python" : "python3";
    execFile(pythonCmd, [scriptPath, outWavPath, text], { timeout: 20000 }, (err, _stdout, stderr) => {
      if (stderr && stderr.trim()) {
        console.log("TTS stderr:", stderr.trim());
      }
      if (err || !fs.existsSync(outWavPath) || fs.statSync(outWavPath).size < 100) {
        if (err) console.warn("pyttsx fallback triggered:", err.message);
        try {
          writeToneWavFallback(outWavPath);
        } catch (fbErr) {
          console.error("Fallback WAV write failed:", fbErr);
        }
      }
      resolve(outWavPath);
    });
  });
}

app.get("/", (_req, res) => {
  res.status(200).json({
    status: "ok",
    hasApiKey: Boolean(GEMINI_API_KEY),
    endpoints: ["/voice", "/chat"],
  });
});

app.post("/chat", async (req, res) => {
  const tmpWav = path.join(os.tmpdir(), `chat_${Date.now()}.wav`);
  try {
    if (!GEMINI_API_KEY) {
      return res.status(500).json({ error: "Missing GEMINI_API_KEY on server" });
    }

    const prompt = (req.body && req.body.text) || "Hello";
    const geminiResult = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: `Reply in 1 short plain sentence for speech output: ${prompt}`,
    });

    const replyText = extractResponseText(geminiResult).trim() || "Got it.";
    await runPyttsx(replyText, tmpWav);

    res.setHeader("Content-Type", "audio/wav");
    const stream = fs.createReadStream(tmpWav);
    stream.on("close", () => fs.unlink(tmpWav, () => {}));
    stream.pipe(res);
  } catch (err) {
    fs.unlink(tmpWav, () => {});
    console.error("Error in /chat:", err);
    res.status(500).json({ error: err.message || "Chat error" });
  }
});

app.post("/voice", upload.single("audio"), async (req, res) => {
  const tmpWav = path.join(os.tmpdir(), `voice_${Date.now()}.wav`);
  try {
    if (!GEMINI_API_KEY) {
      console.error("/voice failed: GEMINI_API_KEY missing");
      return res.status(500).json({ error: "GEMINI_API_KEY is not configured on Render" });
    }

    let audioBuffer = null;
    let mimeType = "audio/wav";

    if (req.file && req.file.buffer && req.file.buffer.length > 0) {
      audioBuffer = req.file.buffer;
      mimeType = req.file.mimetype || "audio/wav";
    } else if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      audioBuffer = req.body;
      const hdrType = String(req.headers["content-type"] || "");
      if (hdrType.startsWith("audio/")) mimeType = hdrType.split(";")[0];
    }

    if (!audioBuffer || audioBuffer.length < 44) {
      return res.status(400).json({ error: "Invalid or empty WAV audio payload" });
    }

    const geminiResult = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                mimeType,
                data: audioBuffer.toString("base64"),
              },
            },
            {
              text:
                "Transcribe the spoken audio and give a short, clear 1-sentence reply suitable for text-to-speech. " +
                'Respond strictly as JSON: {"transcript":"...","reply":"..."}',
            },
          ],
        },
      ],
      config: {
        responseMimeType: "application/json",
      },
    });

    let transcript = "";
    let replyText = "I heard you.";
    const rawText = extractResponseText(geminiResult).trim();

    if (rawText) {
      try {
        const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
        const parsed = JSON.parse(cleaned);
        transcript = String(parsed.transcript || "").trim();
        replyText = String(parsed.reply || replyText).trim();
      } catch {
        replyText = rawText.slice(0, 180);
      }
    }

    console.log("Transcript:", transcript, "| Reply:", replyText);

    await runPyttsx(replyText, tmpWav);

    const stat = fs.statSync(tmpWav);
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Content-Length", stat.size);
    res.setHeader("X-Transcript", encodeURIComponent(transcript));
    res.setHeader("X-Reply-Text", encodeURIComponent(replyText));

    const readStream = fs.createReadStream(tmpWav);
    readStream.on("error", (streamErr) => {
      console.error("Audio stream error:", streamErr);
      if (!res.headersSent) res.status(500).end("Stream error");
    });
    readStream.on("close", () => fs.unlink(tmpWav, () => {}));
    readStream.pipe(res);
  } catch (err) {
    fs.unlink(tmpWav, () => {});
    console.error("Error in /voice:", err);
    res.status(500).json({ error: err.message || "Voice processing failed" });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server listening on port ${PORT}`);
});
