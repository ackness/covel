// A dedicated worker keeps the page's same-origin CSP intact. Its own CSP permits one local origin.
self.onmessage = async ({ data: { url, headers, body } }) => {
  try {
    const response = await fetch(url, {
      method: body === null ? "GET" : "POST", headers, body, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    });
    if (!response.body) throw new Error("Missing model response");
    self.postMessage({
      status: response.status, stream: response.headers.get("content-type")?.toLowerCase().includes("text/event-stream"),
      body: response.body,
    }, [response.body]);
  } catch {
    self.postMessage(null);
  }
};
