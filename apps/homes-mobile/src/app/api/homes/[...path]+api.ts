import { proxyHomesRequest } from "@/lib/server/homes-backend";

/**
 * Every Homes mobile request is proxied to the canonical Neo Homes backend.
 * The path after /api/homes is forwarded unchanged, so feature lanes register
 * their own backend routes without touching this file.
 */
function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  return proxyHomesRequest(request, `${url.pathname}${url.search}`);
}

export function GET(request: Request) {
  return handle(request);
}

export function POST(request: Request) {
  return handle(request);
}

export function PATCH(request: Request) {
  return handle(request);
}

export function PUT(request: Request) {
  return handle(request);
}

export function DELETE(request: Request) {
  return handle(request);
}
