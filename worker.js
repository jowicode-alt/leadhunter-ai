const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ service: "Jowi PrimeBot API", status: "online", mode: "read-only scaffold", exness: "not configured" });
    }
    if (request.method === "GET" && url.pathname === "/api/status") {
      return json({ backend: "online", firebaseAuth: "not integrated", exness: "not connected", trading: "disabled" });
    }
    if (url.pathname.startsWith("/api/")) {
      return json({ error: "This API endpoint is not implemented yet. No broker credentials or trading actions are enabled." }, 501);
    }
    return new Response("Jowi PrimeBot API is online. See /health.", {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
    });
  }
};
