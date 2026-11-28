/**
 * Image MCP tool handlers: generate, edit, list image models.
 *
 * Each handler is a thin server-to-server hop to OmniRoute's own OpenAI-compatible image
 * endpoints (`/v1/images/generations`, `/v1/images/edits`) through `omniRouteFetch`, so the
 * caller's identity, API-key policy, combo routing and usage accounting apply exactly as for
 * a direct HTTP call. Images are returned as native MCP `image` content blocks (base64), plus
 * a short text block with the model, revised prompt and any remote URL.
 */

import { logToolCall } from "../audit.ts";
import { toSafeMcpErrorMessage } from "../errorMessage.ts";
import { omniRouteFetch } from "../internalFetch.ts";
import { handleListModelsCatalog } from "./inferenceTools.ts";

/** Image generation can take minutes on some providers; the default hop timeout is too short. */
const IMAGE_TIMEOUT_MS = 180_000;

export type GenerateImageArgs = {
  prompt: string;
  model: string;
  n?: number;
  size?: string;
  quality?: string;
  style?: string;
  background?: string;
  output_format?: string;
  negative_prompt?: string;
  seed?: number;
  extra?: Record<string, unknown>;
};

export type EditImageArgs = {
  prompt: string;
  model: string;
  images: string[];
  mask?: string;
  n?: number;
  size?: string;
  quality?: string;
  output_format?: string;
  extra?: Record<string, unknown>;
};

type McpTextBlock = { type: "text"; text: string };
type McpImageBlock = { type: "image"; data: string; mimeType: string };
type McpContent = McpTextBlock | McpImageBlock;

/** Sniff the mime type from the first bytes of a base64 payload (default: PNG). */
export function sniffImageMime(b64: string): string {
  const head = b64.slice(0, 16);
  if (head.startsWith("/9j/")) return "image/jpeg";
  if (head.startsWith("iVBOR")) return "image/png";
  if (head.startsWith("R0lGOD")) return "image/gif";
  if (head.startsWith("UklGR")) return "image/webp";
  if (head.startsWith("PHN2Zy") || head.startsWith("PD94bW")) return "image/svg+xml";
  return "image/png";
}

function stripDataUrl(value: string): { data: string; mime?: string } {
  const match = /^data:([^;,]+)?;base64,(.*)$/s.exec(value);
  return match ? { data: match[2], mime: match[1] } : { data: value };
}

/** Convert an `/v1/images/*` response into MCP content blocks. */
export function imageResponseToContent(result: unknown, model: string): McpContent[] {
  const record = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
  const items = Array.isArray(record.data) ? (record.data as unknown[]) : [];
  const content: McpContent[] = [];
  const notes: string[] = [];

  items.forEach((raw, index) => {
    const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
      const { data, mime } = stripDataUrl(item.b64_json);
      content.push({ type: "image", data, mimeType: mime || sniffImageMime(data) });
    }
    if (typeof item.url === "string" && item.url.length > 0 && !item.url.startsWith("data:")) {
      notes.push(`image ${index + 1} url: ${item.url}`);
    } else if (typeof item.url === "string" && item.url.startsWith("data:")) {
      const { data, mime } = stripDataUrl(item.url);
      if (!item.b64_json)
        content.push({ type: "image", data, mimeType: mime || sniffImageMime(data) });
    }
    if (typeof item.revised_prompt === "string" && item.revised_prompt) {
      notes.push(`image ${index + 1} revised_prompt: ${item.revised_prompt}`);
    }
  });

  const summary = `model: ${model}; images: ${content.filter((c) => c.type === "image").length}`;
  content.unshift({ type: "text", text: [summary, ...notes].join("\n") });
  return content;
}

function dropUndefined<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

async function runImageTool(
  toolName: string,
  path: string,
  args: unknown,
  body: Record<string, unknown>,
  model: string
) {
  const start = Date.now();
  try {
    const result = await omniRouteFetch(path, {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
    const content = imageResponseToContent(result, model);
    // Audit the shape, never the (potentially multi-MB) base64 payload.
    await logToolCall(
      toolName,
      args,
      { images: content.filter((c) => c.type === "image").length },
      Date.now() - start,
      true
    );
    const hasImage = content.some((c) => c.type === "image");
    const hasUrl = content.some((c) => c.type === "text" && c.text.includes("url:"));
    if (!hasImage && !hasUrl) {
      return {
        content: [{ type: "text" as const, text: "Error: upstream returned no image data" }],
        isError: true,
      };
    }
    return { content };
  } catch (err) {
    const msg = toSafeMcpErrorMessage(err);
    await logToolCall(toolName, args, null, Date.now() - start, false, msg);
    return { content: [{ type: "text" as const, text: `Error: ${msg}` }], isError: true };
  }
}

export async function handleGenerateImage(args: GenerateImageArgs) {
  const { extra, ...rest } = args;
  const body = dropUndefined({
    ...(extra ?? {}),
    ...rest,
    n: args.n ?? 1,
    response_format: "b64_json",
  });
  return runImageTool("omniroute_generate_image", "/v1/images/generations", args, body, args.model);
}

export async function handleEditImage(args: EditImageArgs) {
  const { extra, images, mask, ...rest } = args;
  const body = dropUndefined({
    ...(extra ?? {}),
    ...rest,
    images: images.map((image_url) => ({ image_url })),
    mask,
    n: args.n ?? 1,
    response_format: "b64_json",
  });
  return runImageTool("omniroute_edit_image", "/v1/images/edits", args, body, args.model);
}

export async function handleListImageModels(args: { provider?: string; query?: string }) {
  return handleListModelsCatalog({ provider: args.provider, capability: "image" });
}
