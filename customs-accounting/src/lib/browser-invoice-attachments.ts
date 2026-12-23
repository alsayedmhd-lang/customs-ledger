export function selectBrowserAttachments() {
  return new Promise<{ canceled: boolean; files: { fileName: string; filePath: string; size: number; browserFile: File }[] }>((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = ".pdf,.jpg,.jpeg,.png,.doc,.docx,.xls,.xlsx";
    input.hidden = true;
    function finish() {
      const files = Array.from(input.files ?? [], (file) => ({
        fileName: file.name,
        filePath: `${file.name}:${file.size}:${file.lastModified}`,
        size: file.size,
        browserFile: file,
      }));
      input.remove();
      resolve({ canceled: files.length === 0, files });
    }
    input.addEventListener("change", finish, { once: true });
    input.addEventListener("cancel", finish, { once: true });
    document.body.append(input);
    input.click();
  });
}

export async function saveBrowserAttachment(base: string, invoiceId: number, name: string, file: File, token: string | null) {
  if (!token) throw new Error("Sign in to upload attachments");
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  const query = new URLSearchParams({ name, hash, size: String(file.size) });
  const response = await fetch(`${base}/upload/${invoiceId}?${query}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
    body: file,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Attachment upload failed");
  return result as { ok: boolean; relativePath: string; storedName: string; fileHash: string };
}
