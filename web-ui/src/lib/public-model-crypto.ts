// The database upgrade runs once per origin, even when two tabs first save concurrently.
// Keep the non-exportable encryption key separate from localStorage and game saves.
async function storageKey(): Promise<CryptoKey> {
  const candidate = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("covel-model-key", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys").add(candidate, "model");
    open.onerror = open.onblocked = () => reject(new Error("Model key storage unavailable"));
    open.onsuccess = () => {
      const db = open.result;
      try {
        const get = db.transaction("keys").objectStore("keys").get("model");
        get.onsuccess = () => resolve(get.result);
        get.onerror = () => reject(get.error);
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}

// Authenticate the whole entry so a storage edit cannot redirect a saved credential.
export async function sealModel(json: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await storageKey(), new TextEncoder().encode(json));
  return "v1:" + btoa(String.fromCharCode(...iv, ...new Uint8Array(data)));
}

export async function openModel(raw: string): Promise<string> {
  const bytes = Uint8Array.from(atob(raw.slice(3)), (c) => c.charCodeAt(0));
  const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, await storageKey(), bytes.subarray(12));
  return new TextDecoder().decode(data);
}
