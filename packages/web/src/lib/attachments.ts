import { createContext } from "react";
import type { FileUIPart, UIMessage } from "ai";
import type { useRpc } from "./trpc";

export const AttachmentSession = createContext("");
export const fileId = (url: string) => url.startsWith("tracer-file:") ? url.slice(12) : "";

export async function resolveFiles(utils: ReturnType<typeof useRpc>, sessionId: string, files: FileUIPart[]) {
  return Promise.all(files.map(async part => {
    const id = fileId(part.url);
    if (!id) return part;
    const url = await utils.client.sessions.attachment.query({ sessionId, id });
    if (!url?.startsWith("data:")) throw new Error("Couldn't load the original attachment");
    return { ...part, url };
  }));
}

async function preview(part: UIMessage["parts"][number]) {
  if (part.type !== "file" || part.url.length < 64_000 || !/^data:image\/(png|jpeg|webp|gif);base64,/i.test(part.url)) return part;
  try {
    const image = new Image();
    image.src = part.url;
    await image.decode();
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 384 / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return part;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const thumbnail = canvas.toDataURL("image/jpeg", 0.72);
    if (thumbnail.startsWith("data:image/jpeg;base64,") && thumbnail.length < Math.min(100_000, part.url.length)) return { ...part, thumbnail };
  } catch { /* A file can still be sent when the browser cannot decode its preview. */ }
  return part;
}

export async function withPreviews(message: UIMessage) {
  return { ...message, parts: await Promise.all(message.parts.map(preview)) };
}
