/** What the Worker's own HTML under /admin has in common. The panel itself has its own policy (panel.ts). */

/** Nothing may load, run or be sent: a page that needs more says so in `headers`. */
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cache-Control": "no-store",
};

export function respond(request: Request, status: number, body: string, type: string, headers: Record<string, string> = {}): Response {
  return new Response(request.method === "HEAD" ? null : body, {
    status,
    headers: { ...SECURITY_HEADERS, "Content-Type": `${type}; charset=utf-8`, ...headers },
  });
}
