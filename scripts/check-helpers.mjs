// For the tests of check.mjs and deploy.mjs: a fetch that answers as Finch does behind Cloudflare Access.

const PAGE = {
  "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const missing = () => json({ error: { code: "not_found" } }, 404);

/** `open`: Access lets everybody through. `noAccess`: only the Worker's own check. `https: false`: http is not redirected. `over`: path to answer. */
export function finchAt(origin, { team, open = false, noAccess = false, https = true, over = {} } = {}) {
  return async (input, init = {}) => {
    const url = new URL(input);
    const path = url.pathname;
    if (path === "/cdn-cgi/access/certs") return json({ keys: [{ kid: "1" }] });
    if (init.redirect !== "manual") throw new Error("a check must not follow redirects");
    if (over[path]) return over[path]();
    const plain = url.protocol === "http:" && origin.startsWith("https:");
    if (plain && https) return new Response(null, { status: 301, headers: { Location: `https://${url.host}${path}` } });
    if (path === "/admin" || path.startsWith("/admin/")) {
      if (open) return new Response("the panel", { headers: PAGE });
      if (noAccess) return new Response("Sign in", { status: 401, headers: { ...PAGE, "Cache-Control": "no-store" } });
      return new Response(null, { status: 302, headers: { Location: `https://${team}/cdn-cgi/access/login/${url.host}?kid=x` } });
    }
    if (path === "/icons/icon-192.png") return new Response("PNG", { headers: { "Content-Type": "image/png", "X-Content-Type-Options": "nosniff" } });
    if (path === "/") return new Response(null, { status: 302, headers: { Location: `${origin}/admin/` } });
    if (path.startsWith("/in/")) return new Response(null, { headers: { "Cache-Control": "no-store" } });
    if (path.startsWith("/status/")) return new Response("<p>There is no status page here.</p>", { status: 404, headers: { ...PAGE, "Content-Type": "text/html; charset=utf-8" } });
    if (path === "/mcp") return plain ? json({}, 403) : json({}, 401, { "WWW-Authenticate": `Bearer realm="finch", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` });
    if (path.startsWith("/api/v1/")) return json({}, 401, { "WWW-Authenticate": 'Bearer realm="finch"' });
    if (path.startsWith("/.well-known/oauth-protected-resource")) return json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    if (path === "/.well-known/oauth-authorization-server") {
      return json({ issuer: origin, authorization_endpoint: `${origin}/admin/oauth/authorize`, token_endpoint: `${origin}/oauth/token`, registration_endpoint: `${origin}/oauth/register` });
    }
    return missing();
  };
}
