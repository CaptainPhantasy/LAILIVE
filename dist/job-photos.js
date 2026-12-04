// On the technician's job page: shrink a camera photo on the phone before it is sent, so a
// 6 MB picture arrives as a few hundred kilobytes and uploads on a weak signal. The form
// works without this script; it then sends the picture as taken, and the server says so if
// it is too large to keep.
(() => {
  const MAX_SIDE = 1600, QUALITY = 0.8;
  const size = bytes => bytes > 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
  async function shrink(file) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', QUALITY));
    if (!blob) throw new Error('no picture');
    return new File([blob], 'job-photo.jpg', { type: 'image/jpeg' });
  }
  for (const form of document.querySelectorAll('[data-photo-form]')) {
    const input = form.querySelector('input[type=file]'), ready = form.querySelector('[data-photo-ready]'), button = form.querySelector('button');
    let working = null;
    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      if (!file) { ready.textContent = ''; return; }
      ready.textContent = 'Getting the photo ready...';
      working = shrink(file).then(small => {
        // Only swap the picture in when shrinking made it smaller.
        if (small.size < file.size) { const swap = new DataTransfer(); swap.items.add(small); input.files = swap.files; }
        ready.textContent = 'Photo ready (' + size(input.files[0].size) + '). Press the button below to keep it with the job.';
      }).catch(() => { ready.textContent = 'Photo chosen (' + size(file.size) + '). Press the button below to keep it with the job.'; });
    });
    form.addEventListener('submit', event => {
      if (form.dataset.sending) { event.preventDefault(); return; }
      if (working && !form.dataset.prepared) { event.preventDefault(); working.finally(() => { form.dataset.prepared = '1'; form.requestSubmit(button); }); return; }
      form.dataset.sending = '1'; button.disabled = true; ready.textContent = 'Sending the photo...';
    });
  }
})();
