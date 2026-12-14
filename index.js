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
  console.warn("WARNING: GEMINI_API_KEY environment variable is not set.");
}

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

function runPyttsx(text, outWavPath) {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(__dirname, "tts.py");
    const pythonCmd = process.platform === "win32" ? "python" : "python3";

    execFile(pythonCmd, [scriptPath, outWavPath, text], { timeout: 25000 }, (err, stdout, stderr) => {
      if (stderr && stderr.trim()) {
        console.log("TTS stderr:", stderr.trim());
      }
      if (err) {
        return reject(err);
      }
      resolve(outWavPath);
    });
  });
}

// Health check for Render
app.get("/", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "esp32-gemini-voice-server",
    endpoints: ["/voice", "/chat"],
  });
});

// Text-only test endpoint (useful for checking Gemini + pyttsx before ESP32 mic wiring)
app.post("/chat", async (req, res) => {
  try {
    const prompt = (req.body && req.body.text) || "Hello from ESP32";
    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: `Keep the reply concise (1-2 short sentences) for a voice assistant:\n${prompt}`,
    });

    const replyText = (response.text || "I did not catch that.").trim();
    const tmpWav = path.join(os.tmpdir(), `reply_${Date.now()}.wav`);

    await runPyttsx(replyText, tmpWav);

    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("X-Transcript", encodeURIComponent(prompt));
    res.setHeader("X-Reply-Text", encodeURIComponent(replyText));

    const stream = fs.createReadStream(tmpWav);
    stream.on("close", () => {
      fs.unlink(tmpWav, () => {});
    });
    stream.pipe(res);
  } catch (err) {
    console.error("Error in /chat:", err);
    res.status(500).json({ error: err.message || "Internal server error" });
  }
});

// Main ESP32 mic endpoint: accepts raw/WAV audio via multipart field "audio" OR raw body
app.post("/voice", upload.single("audio"), async (req, res) => {
  const tmpWav = path.join(os.tmpdir(), `esp32_tts_${Date.now()}.wav`);

  try {
    let audioBuffer = null;
    let mimeType = "audio/wav";

    if (req.file && req.file.buffer && req.file.buffer.length > 0) {
      audioBuffer = req.file.buffer;
      mimeType = req.file.mimetype || "audio/wav";
    } else if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      audioBuffer = req.body;
      mimeType = req.headers["content-type"] || "audio/wav";
    }

    if (!audioBuffer) {
      return res.status(400).json({
        error: "No audio received. Send multipart 'audio' file or raw audio body.",
      });
    }

    const base64Audio = audioBuffer.toString("base64");

    // Step 1: Speech-to-text + response generation via Gemini API
    const geminiResult = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                mimeType: mimeType,
                data: base64Audio,
              },
            },
            {
              text:
                "Transcribe the user's spoken audio accurately, then respond concisely in 1-2 plain sentences suitable for text-to-speech. " +
                'Return strict JSON only with keys "transcript" and "reply".',
            },
          ],
        },
      ],
      config: {
        responseMimeType: "application/json",
      },
    });

    let transcript = "";
    let replyText = "Sorry, I could not understand that.";

    const rawText = (geminiResult.text || "").trim();
    try {
      const parsed = JSON.parse(rawText);
      transcript = (parsed.transcript || "").trim();
      replyText = (parsed.reply || replyText).trim();
    } catch {
      replyText = rawText || replyText;
    }

    // Step 2: Convert reply text to speech using pyttsx3
    await runPyttsx(replyText, tmpWav);

    // Step 3: Stream WAV audio back to ESP32
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Transfer-Encoding", "chunked");
    res.setHeader("X-Transcript", encodeURIComponent(transcript));
    res.setHeader("X-Reply-Text", encodeURIComponent(replyText));

    const readStream = fs.createReadStream(tmpWav);
    readStream.on("error", (streamErr) => {
      console.error("Stream error:", streamErr);
      if (!res.headersSent) {
        res.status(500).end("Audio stream error");
      }
    });
    readStream.on("close", () => {
      fs.unlink(tmpWav, () => {});
    });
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
