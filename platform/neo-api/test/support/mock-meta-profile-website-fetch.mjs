let readCount = 0;

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const authorization = new Headers(init.headers).get("authorization");
  if (authorization !== "Bearer homes-secret-token") {
    return Response.json({ error: { message: "Wrong route token." } }, { status: 403 });
  }
  if (!url.includes("/phone-homes/whatsapp_business_profile")) {
    return Response.json({ error: { message: "Wrong phone route." } }, { status: 404 });
  }
  if ((init.method ?? "GET") === "POST") {
    const form = new URLSearchParams(init.body);
    if (form.get("websites") !== JSON.stringify(["https://homes.withneo.app"])) {
      return Response.json({ error: { message: "Wrong Homes website." } }, { status: 400 });
    }
    return Response.json({ success: true });
  }
  readCount += 1;
  return Response.json({ data: [{ websites: readCount > 1 ? ["https://homes.withneo.app"] : [] }] });
};
