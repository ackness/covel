export function downloadJson(name: string, text: string): void {
  const fileName = name.replace(/[^A-Za-z0-9._-]+/g, "-");
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/json" }),
  );
  const link = document.createElement("a");
  try {
    link.href = url;
    link.download = fileName.endsWith(".json") ? fileName : `${fileName}.json`;
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
