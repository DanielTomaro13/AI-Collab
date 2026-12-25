import type { AttachmentInput } from '../../shared/types.js';

const MAX_DIMENSION = 1600;
const JPEG_QUALITY = 0.84;
const MAX_BYTES = 4.5 * 1024 * 1024;

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl || !dataUrl.startsWith('data:')) {
        reject(new Error('Could not decode selected image.'));
        return;
      }
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not decode selected image.'));
      img.src = dataUrl;
    };
    reader.onerror = () => reject(new Error('Failed to read selected image.'));
    reader.readAsDataURL(file);
  });
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read image data.'));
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
    throw new Error('Please choose an image file (PNG, JPEG, WebP, or GIF).');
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
    throw new Error('Canvas 2D context unavailable.');
  }
  ctx.drawImage(img, 0, 0, width, height);

  const targetMime: AttachmentInput['mimeType'] =
    file.type === 'image/png' ? 'image/png' : 'image/jpeg';

  const toBlob = (mime: string, quality?: number) =>
    new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Failed to encode resized image.'))),
        mime,
        quality
      );
    });

  let blob = await toBlob(targetMime, targetMime === 'image/jpeg' ? JPEG_QUALITY : undefined);
  let finalMime: AttachmentInput['mimeType'] = targetMime;

  // Fallback to JPEG if PNG is still too large
  if (blob.size > MAX_BYTES) {
    blob = await toBlob('image/jpeg', 0.72);
    finalMime = 'image/jpeg';
  }

  if (blob.size > MAX_BYTES) {
    throw new Error('Image is still larger than 4.5 MB after compression.');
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
