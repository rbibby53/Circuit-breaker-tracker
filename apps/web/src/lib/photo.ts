/** Longest side sent for reading; larger pictures are scaled down by the reader anyway. */
const MAX_SIDE = 1568;

/**
 * A picture as it is sent to be read: scaled down and re-encoded as JPEG in the browser. That
 * keeps a phone photo small, drops its location and device data, and turns an iPhone HEIC into
 * a format the reader takes. A PDF goes as it is.
 */
export async function pictureForReading(file: File): Promise<Blob> {
  if (file.type === 'application/pdf') return file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('That file isn’t a photo or a PDF.');
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.85));
  if (!blob) throw new Error('That photo couldn’t be prepared. Try another one.');
  return blob;
}
