'use strict';

function setPreview(previewId, dataUrl) {
  const preview = document.getElementById(previewId);
  if (!preview || !dataUrl) return;
  preview.src = dataUrl;
  preview.style.display = 'block';
}

function readFileAsDataURL(file) {
  return new Promise(function (resolve, reject) {
    if (!file) return resolve('');
    const reader = new FileReader();
    reader.onload = function () { resolve(reader.result || ''); };
    reader.onerror = function () { reject(new Error('read failed')); };
    reader.readAsDataURL(file);
  });
}

function compressDataURL(dataUrl, maxSide, quality) {
  return new Promise(function (resolve) {
    if (!dataUrl) return resolve('');
    const img = new Image();
    img.onload = function () {
      try {
        let w = img.width || 800;
        let h = img.height || 800;
        if (w > maxSide || h > maxSide) {
          if (w > h) {
            h = Math.round(h * (maxSide / w));
            w = maxSide;
          } else {
            w = Math.round(w * (maxSide / h));
            h = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality || 0.85));
      } catch (e) {
        resolve(dataUrl);
      }
    };
    img.onerror = function () { resolve(dataUrl); };
    img.src = dataUrl;
  });
}

function bindFileInput(fileId, previewId, hiddenId) {
  const input = document.getElementById(fileId);
  const hidden = document.getElementById(hiddenId);
  if (!input || !hidden) return;

  input.addEventListener('change', async function () {
    const file = input.files && input.files[0];
    if (!file) {
      hidden.value = '';
      const preview = document.getElementById(previewId);
      if (preview) {
        preview.removeAttribute('src');
        preview.style.display = 'none';
      }
      return;
    }
    try {
      let dataUrl = await readFileAsDataURL(file);
      dataUrl = await compressDataURL(dataUrl, 1600, 0.85);
      if (!dataUrl || dataUrl.indexOf('data:image') !== 0) {
        throw new Error('invalid image data');
      }
      hidden.value = dataUrl;
      setPreview(previewId, dataUrl);
    } catch (e) {
      hidden.value = '';
      alert('Could not read that image. Please try another photo (JPG/PNG preferred).');
    }
  });
}

document.addEventListener('DOMContentLoaded', function () {
  bindFileInput('id_front_file', 'id_front_preview', 'id_front_data');
  bindFileInput('id_back_file', 'id_back_preview', 'id_back_data');
  bindFileInput('id_photo_file', 'id_preview', 'id_photo_data');
  bindFileInput('face_photo_file', 'face_preview', 'face_photo_data');

  const joinForm = document.getElementById('micran-join-form');
  if (joinForm) {
    let joinSubmitting = false;
    joinForm.addEventListener('submit', async function (e) {
      if (joinSubmitting) return;
      e.preventDefault();

      const frontInput = document.getElementById('id_front_file');
      const backInput = document.getElementById('id_back_file');
      const frontHidden = document.getElementById('id_front_data');
      const backHidden = document.getElementById('id_back_data');
      const btn = joinForm.querySelector('button[type="submit"]');
      const originalBtnText = btn ? btn.textContent : 'Submit MICRAN KYC';

      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Uploading...';
      }

      try {
        // Re-process files on submit so hidden fields are always filled
        // even if the change event was missed or CSP blocked earlier scripts.
        if (frontInput && frontInput.files && frontInput.files[0]) {
          let d = await readFileAsDataURL(frontInput.files[0]);
          d = await compressDataURL(d, 1600, 0.85);
          frontHidden.value = d;
          setPreview('id_front_preview', d);
        }
        if (backInput && backInput.files && backInput.files[0]) {
          let d = await readFileAsDataURL(backInput.files[0]);
          d = await compressDataURL(d, 1600, 0.85);
          backHidden.value = d;
          setPreview('id_back_preview', d);
        }
      } catch (err) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = originalBtnText;
        }
        alert('Could not process images. Please try again.');
        return;
      }

      if (!frontHidden || !backHidden || !frontHidden.value || !backHidden.value) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = originalBtnText;
        }
        alert('Please select both National ID front and back photos, wait for the preview, then submit.');
        return;
      }

      joinSubmitting = true;
      HTMLFormElement.prototype.submit.call(joinForm);
    });
  }

  const loanForm = document.getElementById('micran-loan-form');
  if (loanForm) {
    let loanSubmitting = false;
    loanForm.addEventListener('submit', async function (e) {
      if (loanSubmitting) return;
      e.preventDefault();

      const idInput = document.getElementById('id_photo_file');
      const faceInput = document.getElementById('face_photo_file');
      const idHidden = document.getElementById('id_photo_data');
      const faceHidden = document.getElementById('face_photo_data');
      const btn = loanForm.querySelector('button[type="submit"]');
      const originalBtnText = btn ? btn.textContent : 'Submit';

      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Uploading...';
      }

      try {
        if (idInput && idInput.files && idInput.files[0]) {
          let d = await readFileAsDataURL(idInput.files[0]);
          d = await compressDataURL(d, 1600, 0.85);
          idHidden.value = d;
          setPreview('id_preview', d);
        }
        if (faceInput && faceInput.files && faceInput.files[0]) {
          let d = await readFileAsDataURL(faceInput.files[0]);
          d = await compressDataURL(d, 1600, 0.85);
          faceHidden.value = d;
          setPreview('face_preview', d);
        }
      } catch (err) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = originalBtnText;
        }
        alert('Could not process images. Please try again.');
        return;
      }

      if (!idHidden || !faceHidden || !idHidden.value || !faceHidden.value) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = originalBtnText;
        }
        alert('Please upload both National ID and face photos.');
        return;
      }

      loanSubmitting = true;
      HTMLFormElement.prototype.submit.call(loanForm);
    });
  }
});
