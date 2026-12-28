const ALLOWED_IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/;

/**
 * Bygger ett säkert HTTP-svar för en base64-kodad data-URL (profilbild eller logotyp).
 * Tillåter aldrig redirect till godtyckliga URL:er (#44, #60, #61, #79), blockerar SVG (lagrad XSS)
 * och skickar Cache-Control: private så delade proxy-/CDN-cachar inte lagrar inloggat innehåll (#41).
 */
export function imageDataUrlResponse(raw: string, invalidMsg = "Invalid image"): Response {
  const match = raw.match(/^data:([^;]+);base64,(.*)$/);
  if (!match) {
    return new Response(invalidMsg, { status: 400 });
  }
  const contentType = match[1].toLowerCase();
  if (!ALLOWED_IMAGE_MIME.test(contentType)) {
    return new Response("Unsupported media type", { status: 415 });
  }
  const buffer = Buffer.from(match[2], "base64");
  return new Response(buffer, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=3600",
    },
  });
}
