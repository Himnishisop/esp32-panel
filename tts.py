import sys
import os
import wave
import struct
import math

out_path = sys.argv[1]
text = sys.argv[2]

def write_fallback_wav(path, duration_sec=0.4, freq=440.0):
    sample_rate = 16000
    n_samples = int(sample_rate * duration_sec)
    with wave.open(path, "w") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        for i in range(n_samples):
            env = math.sin(math.pi * i / n_samples)
            sample = int(2000 * env * math.sin(2 * math.pi * freq * i / sample_rate))
            frames.extend(struct.pack("<h", sample))
        wf.writeframes(frames)

try:
    import pyttsx3
    engine = pyttsx3.init()
    engine.setProperty("rate", 165)
    engine.save_to_file(text, out_path)
    engine.runAndWait()
    if not os.path.exists(out_path) or os.path.getsize(out_path) < 100:
        write_fallback_wav(out_path)
except Exception as e:
    sys.stderr.write(f"pyttsx3 warning: {e}\n")
    write_fallback_wav(out_path)
