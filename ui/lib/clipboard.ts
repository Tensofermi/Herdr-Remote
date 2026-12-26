export function showNotice(message: string) {
  window.dispatchEvent(new CustomEvent('herdr-notice', { detail: message }));
}

export async function copyText(raw: string): Promise<boolean> {
  // Trim the trailing newline of fenced code so a terminal paste cannot
  // accidentally submit the last line.
  const text = raw.trimEnd();
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // A read-only selection works in WebViews without Clipboard API access.
    const field = document.createElement('textarea');
    field.value = text;
    field.readOnly = true;
    field.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
    document.body.appendChild(field);
    try {
      field.focus();
      field.select();
      field.setSelectionRange(0, text.length);
      if (document.execCommand('copy')) return true;
    } catch { /* Fall through to the manual copy hint. */ }
    finally { field.remove(); }
    showNotice('复制失败，请长按内容手动复制');
    return false;
  }
}
