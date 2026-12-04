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
    let working = null, busy = false, choice = 0;
    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      // Each choice gets a number. A photo that finishes shrinking after another was chosen is
      // dropped: only the latest choice may replace the file or say it is ready.
      const mine = ++choice;
      if (!file) { busy = false; ready.textContent = ''; return; }
      ready.textContent = 'Getting the photo ready...';
      busy = true;
      working = shrink(file).then(small => {
        if (mine !== choice) return;
        // Only swap the picture in when shrinking made it smaller.
        if (small.size < file.size) { const swap = new DataTransfer(); swap.items.add(small); input.files = swap.files; }
        ready.textContent = 'Photo ready (' + size(input.files[0].size) + '). Press the button below to keep it with the job.';
      }).catch(() => { if (mine === choice) ready.textContent = 'Photo chosen (' + size(file.size) + '). Press the button below to keep it with the job.'; })
        .finally(() => { if (mine === choice) busy = false; });
    });
    form.addEventListener('submit', event => {
      if (form.dataset.sending) { event.preventDefault(); return; }
      // Pressed while the photo is still being shrunk: wait for it, then send. The second
      // send is asked for on a later turn, because a browser ignores a form that asks to be
      // submitted while it is still handling its own submit.
      if (busy) { event.preventDefault(); ready.textContent = 'Getting the photo ready, then sending...'; const waiting = choice; working.finally(() => setTimeout(() => { if (waiting === choice) form.requestSubmit(button); }, 0)); return; }
      form.dataset.sending = '1'; button.disabled = true; ready.textContent = 'Sending the photo...';
    });
  }
})();
