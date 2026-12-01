import type { ImageAttachment, LlmProvider } from "@/lib/llm";
import { getModelCapabilities } from "@/lib/model-discovery";
import { readInstanceSettings } from "@/lib/settings";
import { fetchMediaBytes, type WaMessage } from "@/lib/wa-daemon";

/**
 * Node-native Base64 vision attachment loader (PLAN.md § Media & Voice Phasing).
 *
 * Gating rules:
 * 1. `settings.images_enabled` must be true.
 * 2. The selected model must support `vision`:
 *    - If the model exists in the discovered catalog (`POST /api/models/refresh`),
 *      its `vision` flag is authoritative (`false` blocks image attachment).
 *    - If the catalog hasn't been refreshed yet (or a manual slug isn't in it),
 *      conservative family heuristics apply (e.g. Claude 3+/4+/5+, GPT-4o/4.1/5/o-series,
 *      Gemini, and known Ollama vision families like llava/vl/gemma3; text-only
 *      models like llama3.2 or gpt-3.5 return false).
 * 3. Video messages are NEVER downloaded or attached.
 */

const MAX_VISION_IMAGES = 2;

function inferDefaultVisionSupport(provider: LlmProvider, model: string): boolean {
  if (provider === "mock") return false;
  const id = model.trim().toLowerCase();
  if (!id) return false;
  switch (provider) {
    case "anthropic":
      return /^claude-/.test(id);
    case "openai":
      return /^(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o1|o3|o4|chatgpt-)/.test(id);
    case "gemini":
      return /^gemini-/.test(id);
    case "openrouter":
      return /(claude-|gpt-4o|gpt-4\.1|gpt-5|gemini-|vision|-vl\b|llava|pixtral|qwen.*vl)/.test(id);
    case "ollama":
      return /(llava|vision|-vl\b|vl:|gemma3|minicpm-v|moondream|bakllava|mistral-small3)/.test(id);
  }
}

export function modelSupportsVision(provider: LlmProvider, model: string): boolean {
  if (provider === "mock") return false;
  try {
    const caps = getModelCapabilities(provider, model);
    if (caps) return Boolean(caps.vision);
  } catch {
    // Fall back to conservative family check when crm.db is unavailable.
  }
  return inferDefaultVisionSupport(provider, model);
}

/**
 * Fetch up to `MAX_VISION_IMAGES` available image attachments from the daemon
 * and encode them as Base64 natively in Node. Returns `[]` when images are
 * disabled, the model lacks vision support, or no available images exist.
 */
export async function loadVisionAttachments(
  chatJid: string,
  messages: WaMessage[],
  targetMsg: WaMessage | undefined,
  provider: LlmProvider,
  model: string,
): Promise<ImageAttachment[]> {
  if (process.env.TRIAGE_MOCK === "true") return [];
  try {
    if (!readInstanceSettings().images_enabled) return [];
  } catch {
    // Default images_enabled = true if settings read fails.
  }
  if (!modelSupportsVision(provider, model)) return [];

  const candidates: WaMessage[] = [];
  const seen = new Set<string>();
  const pushIfImage = (m: WaMessage | undefined): void => {
    if (!m) return;
    if (m.media?.kind !== "image" || !m.media.available) return;
    const key = `${m.id}|${m.from_me}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(m);
  };

  // Prioritize the target message first, then newest images in the window.
  pushIfImage(targetMsg);
  for (let i = messages.length - 1; i >= 0 && candidates.length < MAX_VISION_IMAGES; i--) {
    pushIfImage(messages[i]);
  }

  const attachments: ImageAttachment[] = [];
  for (const msg of candidates.slice(0, MAX_VISION_IMAGES)) {
    const fetched = await fetchMediaBytes(chatJid, msg.id, msg.from_me);
    if (!fetched) continue;
    attachments.push({
      mimeType: fetched.mime,
      base64: fetched.buffer.toString("base64"),
    });
  }
  return attachments;
}
