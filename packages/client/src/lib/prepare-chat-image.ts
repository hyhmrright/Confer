// The gateway and its vision providers accept images up to 5 MiB per file.
export const CHAT_IMAGE_LIMIT = 5 * 1024 * 1024;

export async function prepareChatImage(file: File): Promise<File> {
  if (file.size <= CHAT_IMAGE_LIMIT || !['image/jpeg', 'image/png'].includes(file.type))
    return file;

  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');

    let scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
    for (;;) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, file.type, 0.88),
      );
      if (!blob || blob.type !== file.type) throw new Error('Image encoding failed');
      if (blob.size <= CHAT_IMAGE_LIMIT) return new File([blob], file.name, { type: blob.type });
      if (Math.max(canvas.width, canvas.height) <= 1) throw new Error('Image exceeds limit');
      scale *= 0.7;
    }
  } finally {
    bitmap.close();
  }
}
