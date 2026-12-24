// Any picture the browser can show (WebP and SVG too) becomes a PNG the documents can print:
// 1,200 pixels across at most, and made smaller until it fits what the server keeps.
const MAX_BYTES = 600_000;
const read = file => new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error('That file could not be read. Try another one.')); reader.readAsDataURL(file); });
const show = url => new Promise((resolve, reject) => { const image = new Image(); image.onload = () => resolve(image); image.onerror = () => reject(new Error('That file is not a picture this page can open. Try a PNG or JPEG.')); image.src = url; });

export async function toPng(source) {
  const image = await show(typeof source === 'string' ? source : await read(source));
  // An SVG with no size of its own reports none.
  const width = image.naturalWidth || 600, height = image.naturalHeight || 300;
  for (let side = 1200; side >= 150; side = Math.round(side * 0.75)) {
    const scale = Math.min(1, side / Math.max(width, height)), canvas = document.createElement('canvas');
    canvas.width = Math.max(16, Math.round(width * scale)); canvas.height = Math.max(16, Math.round(height * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    const picture = canvas.toDataURL('image/png');
    if (picture.length * 0.75 <= MAX_BYTES) return picture;
  }
  throw new Error('That picture is too detailed to use as a logo. Try a simpler one.');
}
