// Rug Odds' own copy (from research, 2026-12-01). Takes the secret parts of an RPC address (a paid key) out of any text before it's shown or stored. Its own module so
// the RPC client and the key file both use the one copy.
export function scrub(text, url) {
  let s = String(text ?? "");
  if (!url) return s;
  const parts = [url, url.replace(/\/+$/, "")];
  let shown = "(paid key)";
  try {
    const u = new URL(url);
    shown = `${u.protocol}//${u.host}/(paid key)`; // the whole address keeps its host, so an error still says where it went
    if ((u.pathname + u.search).length > 1) parts.push(u.pathname + u.search);
    for (const v of u.searchParams.values()) if (v.length >= 6) parts.push(v);
    for (const seg of u.pathname.split("/")) if (seg.length >= 12) parts.push(seg);
    if (u.username) parts.push(u.username);
    if (u.password) parts.push(u.password);
  } catch {}
  const whole = new Set(parts.slice(0, 2));
  for (const p of parts.sort((a, b) => b.length - a.length)) if (p) s = s.split(p).join(whole.has(p) ? shown : "(paid key)");
  return s;
}

