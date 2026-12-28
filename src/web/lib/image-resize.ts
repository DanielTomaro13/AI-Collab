import type { AttachmentInput } from '../../shared/types.js';

const MAX_DIMENSION = 1600;
/** Three pictures have to fit into one message, and sent as text they grow by a third. */
const MAX_BYTES = 1.4 * 1024 * 1024;
const JPEG_QUALITIES = [0.84, 0.72, 0.5];

function unreadable(file: File): Error {
  return new Error(`"${file.name}" could not be opened as a picture. Use a JPEG or PNG file.`);
}

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl || !dataUrl.startsWith('data:')) {
        reject(unreadable(file));
        return;
      }
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(unreadable(file));
      img.src = dataUrl;
    };
    reader.onerror = () => reject(unreadable(file));
    reader.readAsDataURL(file);
  });
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('The picture could not be read. Try another one.'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Resizes and compresses a mobile photo/screenshot client-side using Canvas
 * so uploads stay fast over 5G and within server size limits.
 */
export async function resizeImageFile(file: File): Promise<{
  attachment: AttachmentInput;
  previewUrl: string;
}> {
  if (!file.type.startsWith('image/')) {
    throw unreadable(file);
  }

  const img = await loadImage(file);
  let width = img.naturalWidth || img.width;
  let height = img.naturalHeight || img.height;

  if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
    const scale = Math.min(MAX_DIMENSION / width, MAX_DIMENSION / height);
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('This browser cannot prepare pictures. Send your message without one.');
  }
  const toBlob = (mime: string, quality?: number) =>
    new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('The picture could not be made smaller. Try another one.'))),
        mime,
        quality
      );
    });

  // PNG keeps the text in a screenshot sharp, but a photo saved as PNG is many times larger.
  let finalMime: AttachmentInput['mimeType'] = 'image/png';
  let blob: Blob | null = null;
  if (file.type === 'image/png') {
    ctx.drawImage(img, 0, 0, width, height);
    blob = await toBlob('image/png');
  }

  if (!blob || blob.size > MAX_BYTES) {
    finalMime = 'image/jpeg';
    // JPEG has no see-through parts and would turn them black.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    for (const quality of JPEG_QUALITIES) {
      blob = await toBlob('image/jpeg', quality);
      if (blob.size <= MAX_BYTES) break;
    }
  }

  if (!blob || blob.size > MAX_BYTES) {
    throw new Error(`"${file.name}" is too large to send. Try a smaller picture or a screenshot of it.`);
  }

  const dataBase64 = await blobToBase64(blob);
  const safeName = (file.name || 'photo.jpg').slice(0, 180);

  return {
    attachment: {
      filename: safeName,
      mimeType: finalMime,
      dataBase64,
      sizeBytes: blob.size,
    },
    previewUrl: `data:${finalMime};base64,${dataBase64}`,
  };
}
