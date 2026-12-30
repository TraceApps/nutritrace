// Files are kept as data URLs in the demo's database, since there is nowhere
// to upload them. The same file in every Trace app.
const MAX_FILE = 5 * 1024 * 1024;

export function dataUrl(file) {
  if (file.size > MAX_FILE) return Promise.reject(new Error('Files in the demo can be up to 5 MB'));
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
