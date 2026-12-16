'use strict';
document.addEventListener('DOMContentLoaded', () => {
  const button = document.getElementById('copy-ref');
  const field = document.getElementById('ref-link');
  if (!button || !field) return;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(field.value);
      button.textContent = 'Copied';
    } catch {
      field.select();
      button.textContent = 'Select and copy';
    }
  });
});
