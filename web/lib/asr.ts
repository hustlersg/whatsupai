import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  getAllSettings,
  getSetting,
  getVoiceTranscript,
  upsertVoiceTranscript,
} from "@/lib/crm-db";
import { sanitizeError } from "@/lib/secrets";
import { fetchMediaBytes, type WaMessage } from "@/lib/wa-daemon";

const execFileAsync = promisify(execFile);

/**
 * Voice note ASR transcription (PLAN.md § Media & Voice Phasing).
 *
 * Cloud API first (OpenAI Whisper / Gemini audio), with an optional local
 * Linux `faster-whisper` CLI hook (`ASR_PROVIDER=local` + `FASTER_WHISPER_CMD`
 * or `faster-whisper` on PATH). Transcripts are cached in `crm.db`
 * `voice_transcripts` so they persist beyond the 7-day audio file retention
 * window and never trigger duplicate ASR calls.
 */

export const ASR_PROVIDERS = ["openai", "gemini", "local", "mock"] as const;
export type AsrProvider = (typeof ASR_PROVIDERS)[number];

export const DEFAULT_ASR_MODELS: Record<AsrProvider, string> = {
  openai: "whisper-1",
  gemini: "gemini-3.5-flash-lite",
  local: "base",
  mock: "mock",
};

export function isAsrProvider(value: string): value is AsrProvider {
  return (ASR_PROVIDERS as readonly string[]).includes(value);
}

export function isAsrProviderConfigured(provider: AsrProvider): boolean {
  switch (provider) {
    case "openai":
      return Boolean(process.env.OPENAI_API_KEY?.trim());
    case "gemini":
      return Boolean(process.env.GEMINI_API_KEY?.trim());
    case "local":
      return Boolean(process.env.FASTER_WHISPER_CMD?.trim());
    case "mock":
      return true;
  }
}

function readSettingsSafe(): Record<string, string> {
  try {
    return getAllSettings();
  } catch {
    return {};
  }
}

export function resolveAsrTarget(): { provider: AsrProvider; model: string } {
  if (process.env.TRIAGE_MOCK === "true") return { provider: "mock", model: "mock" };

  const settings = readSettingsSafe();
  const settingProvider = (settings.asr_provider ?? "").trim();
  const settingModel = (settings.asr_model ?? "").trim();
  const envProvider = (process.env.ASR_PROVIDER ?? "").trim();
  const envModel = (process.env.ASR_MODEL ?? "").trim();

  const explicit = settingProvider || envProvider;
  let provider: AsrProvider;
  if (explicit) {
    if (!isAsrProvider(explicit)) {
      throw new Error(`Unknown ASR provider "${explicit}"`);
    }
    if (explicit === "openai" && !isAsrProviderConfigured("openai")) {
      throw new Error('ASR provider "openai" selected but OPENAI_API_KEY is missing');
    }
    if (explicit === "gemini" && !isAsrProviderConfigured("gemini")) {
      throw new Error('ASR provider "gemini" selected but GEMINI_API_KEY is missing');
    }
    provider = explicit;
  } else if (isAsrProviderConfigured("openai")) {
    provider = "openai";
  } else if (isAsrProviderConfigured("gemini")) {
    provider = "gemini";
  } else if (isAsrProviderConfigured("local")) {
    provider = "local";
  } else {
    provider = "mock";
  }

  const model = settingModel || envModel || DEFAULT_ASR_MODELS[provider];
  return { provider, model };
}

function extForAudioMime(mime: string): string {
  const clean = mime.split(";", 1)[0].trim().toLowerCase();
  if (clean === "audio/mpeg" || clean === "audio/mp3") return "mp3";
  if (clean === "audio/mp4") return "m4a";
  if (clean === "audio/aac") return "aac";
  if (clean === "audio/wav") return "wav";
  if (clean === "audio/webm") return "webm";
  if (clean === "audio/opus") return "opus";
  return "ogg";
}

async function transcribeWithOpenAI(
  buffer: Buffer,
  mime: string,
  model: string,
): Promise<string> {
  const baseUrl = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const ext = extForAudioMime(mime);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buffer)], { type: mime }), `voice.${ext}`);
  form.append("model", model);

  const res = await fetch(`${baseUrl}/audio/transcriptions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenAI ASR failed (HTTP ${res.status}): ${sanitizeError(body)}`);
  }
  const data = (await res.json()) as { text?: string };
  return (data.text ?? "").trim();
}

async function transcribeWithGemini(
  buffer: Buffer,
  mime: string,
  model: string,
): Promise<string> {
  const baseUrl = (
    process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta"
  ).replace(/\/+$/, "");
  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${process.env.GEMINI_API_KEY}`;
  const cleanMime = mime.split(";", 1)[0].trim().toLowerCase() || "audio/ogg";
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            {
              text: "Transcribe this WhatsApp voice note verbatim in its original language. Return only the transcript text.",
            },
            {
              inlineData: {
                mimeType: cleanMime,
                data: buffer.toString("base64"),
              },
            },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Gemini ASR failed (HTTP ${res.status}): ${sanitizeError(body)}`);
  }
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
  };
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  return parts.map((p) => p.text ?? "").join("").trim();
}

function parseCommandSpec(raw: string): { bin: string; prefixArgs: string[] } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed) as unknown;
      if (Array.isArray(arr) && arr.length > 0 && arr.every((x) => typeof x === "string")) {
        return { bin: arr[0], prefixArgs: arr.slice(1) };
      }
    } catch {
      // Fall through to whitespace split.
    }
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return { bin: parts[0] || "faster-whisper", prefixArgs: parts.slice(1) };
}

async function transcribeWithLocalFasterWhisper(
  buffer: Buffer,
  mime: string,
  model: string,
): Promise<string> {
  const { bin, prefixArgs } = parseCommandSpec(process.env.FASTER_WHISPER_CMD || "faster-whisper");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "whatsupai-asr-"));
  const audioPath = path.join(tmpDir, `voice.${extForAudioMime(mime)}`);
  try {
    fs.writeFileSync(audioPath, buffer);
    const { stdout } = await execFileAsync(
      bin,
      [...prefixArgs, audioPath, "--model", model, "--output_format", "txt"],
      { timeout: 120_000, maxBuffer: 2 * 1024 * 1024 },
    );
    const txtPath = path.join(tmpDir, "voice.txt");
    if (fs.existsSync(txtPath)) {
      return fs.readFileSync(txtPath, "utf8").trim();
    }
    return stdout.trim();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Transcribe one audio message (cached in `crm.db` `voice_transcripts`).
 * Returns null when voice ASR is disabled, audio bytes are unavailable, or
 * transcription fails (never throws so text triage still proceeds).
 */
export async function transcribeAudioMessage(
  chatJid: string,
  msg: WaMessage,
): Promise<string | null> {
  if (msg.media?.kind !== "audio") return null;
  if (process.env.TRIAGE_MOCK === "true") return null;

  try {
    if (getSetting("voice_enabled") === "false") return null;
  } catch {
    // Default voice_enabled = true if settings read fails.
  }

  try {
    const cached = getVoiceTranscript(chatJid, msg.id, msg.from_me);
    if (cached?.transcript) return cached.transcript;
  } catch {
    // Continue if crm.db read fails.
  }

  if (!msg.media.available) return null;
  const fetched = await fetchMediaBytes(chatJid, msg.id, msg.from_me);
  if (!fetched) return null;

  try {
    const target = resolveAsrTarget();
    let transcript = "";
    if (target.provider === "mock") {
      return null;
    } else if (target.provider === "openai") {
      transcript = await transcribeWithOpenAI(fetched.buffer, fetched.mime, target.model);
    } else if (target.provider === "gemini") {
      transcript = await transcribeWithGemini(fetched.buffer, fetched.mime, target.model);
    } else if (target.provider === "local") {
      transcript = await transcribeWithLocalFasterWhisper(fetched.buffer, fetched.mime, target.model);
    }
    if (!transcript) return null;
    try {
      upsertVoiceTranscript({
        conversation_id: chatJid,
        message_id: msg.id,
        from_me: msg.from_me,
        transcript,
        provider: target.provider,
        model: target.model,
      });
    } catch (dbErr) {
      console.error(
        "[asr] failed to cache transcript:",
        dbErr instanceof Error ? dbErr.message : dbErr,
      );
    }
    return transcript;
  } catch (error) {
    console.error(
      `[asr] transcription failed for ${chatJid}/${msg.id}:`,
      sanitizeError(error),
    );
    return null;
  }
}

const MAX_AUDIO_TRANSCRIBES_PER_RUN = 3;

/**
 * Enrich audio messages in `messages` and `targetMsg` with cached or freshly
 * transcribed text (`[voice note transcript]: ...`) so Stage 1 memory and
 * Stage 2 triage operate on the spoken words.
 */
export async function enrichMessagesWithTranscripts(
  chatJid: string,
  messages: WaMessage[],
  targetMsg: WaMessage,
): Promise<{ messages: WaMessage[]; targetMsg: WaMessage }> {
  const transcripts = new Map<string, string>();
  const keyOf = (m: WaMessage) => `${m.id}|${m.from_me}`;

  const candidates: WaMessage[] = [];
  if (targetMsg.media?.kind === "audio") candidates.push(targetMsg);
  for (let i = messages.length - 1; i >= 0 && candidates.length < MAX_AUDIO_TRANSCRIBES_PER_RUN; i--) {
    const m = messages[i];
    if (m.media?.kind === "audio" && !candidates.some((c) => keyOf(c) === keyOf(m))) {
      candidates.push(m);
    }
  }

  for (const m of candidates) {
    const text = await transcribeAudioMessage(chatJid, m);
    if (text) transcripts.set(keyOf(m), text);
  }

  if (transcripts.size === 0) return { messages, targetMsg };

  const apply = (m: WaMessage): WaMessage => {
    const t = transcripts.get(keyOf(m));
    if (!t) return m;
    return { ...m, text: `[voice note transcript]: ${t}` };
  };

  return {
    messages: messages.map(apply),
    targetMsg: apply(targetMsg),
  };
}
