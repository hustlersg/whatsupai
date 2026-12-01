import { NextResponse } from "next/server";
import { readInstanceSettings } from "@/lib/settings";
import { fetchMediaBytes, isBackendConfigured } from "@/lib/wa-daemon";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SAFE_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const SAFE_AUDIO_MIMES = new Set([
  "audio/ogg",
  "audio/opus",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/aac",
  "audio/wav",
  "audio/webm",
]);

/**
 * Safe media preview proxy for the review drawer (images + voice notes).
 * Fetches bytes from the daemon's `/api/media/:chatJid/:messageId` endpoint
 * (never touching daemon disk paths directly), enforces `images_enabled` /
 * `voice_enabled`, whitelists safe raster image & audio MIME types (never SVG),
 * and sets `nosniff` + `default-src 'none'`.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const url = new URL(request.url);
  const chatJid = url.searchParams.get("chat_jid")?.trim() ?? "";
  const messageId = url.searchParams.get("message_id")?.trim() ?? "";
  const fromMeParam = url.searchParams.get("from_me");

  if (!chatJid || !messageId) {
    return NextResponse.json(
      { error: "bad_request", message: "chat_jid and message_id are required" },
      { status: 400 },
    );
  }
  if (process.env.TRIAGE_MOCK === "true" || !isBackendConfigured()) {
    return NextResponse.json({ error: "not_found", message: "Media unavailable" }, { status: 404 });
  }

  const fromMe = fromMeParam === "1" ? 1 : fromMeParam === "0" ? 0 : undefined;
  const media = await fetchMediaBytes(chatJid, messageId, fromMe);
  if (!media) {
    return NextResponse.json({ error: "not_found", message: "Media not found or expired" }, { status: 404 });
  }

  const settings = readInstanceSettings();
  const isImage = SAFE_IMAGE_MIMES.has(media.mime);
  const isAudio = SAFE_AUDIO_MIMES.has(media.mime);
  if (isImage && !settings.images_enabled) {
    return NextResponse.json({ error: "disabled", message: "Image previews are disabled" }, { status: 404 });
  }
  if (isAudio && !settings.voice_enabled) {
    return NextResponse.json({ error: "disabled", message: "Voice previews are disabled" }, { status: 404 });
  }

  const contentType = isImage
    ? media.mime === "image/jpg"
      ? "image/jpeg"
      : media.mime
    : isAudio
      ? media.mime
      : "application/octet-stream";

  return new NextResponse(new Uint8Array(media.buffer), {
    status: 200,
    headers: {
      "content-type": contentType,
      "content-length": String(media.buffer.length),
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
      "cache-control": "private, max-age=3600",
    },
  });
}
