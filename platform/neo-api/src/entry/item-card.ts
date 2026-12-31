import { MAX_IMAGE_BYTES } from "../commerce/owner-publication";
import type { PublicPersonalItem } from "../commerce/personal-items";
import type { AppDatabase } from "../shared/db";
import { findPrivateUpload } from "../shared/uploads";

// Call only after the locked public read has matched the approved derivative set.
export async function cardSource(tx: AppDatabase, id: string | undefined, facts: PublicPersonalItem, link: { url: string; advertised: Date; validUntil: Date }) {
  if (!id) return;
  const upload = await findPrivateUpload(tx, id);
  if (!upload || upload.byteSize < 1 || upload.byteSize > MAX_IMAGE_BYTES) return;
  if (link.validUntil.getTime() <= Date.now()) return;
  const price = BigInt(facts.priceKobo);
  const text = {
    title: facts.name,
    price: "₦" + (price / 100n).toLocaleString("en-NG") + "." + String(price % 100n).padStart(2, "0"),
    details: [facts.area, facts.condition, facts.model !== facts.name && facts.model, facts.variant, facts.size,
      facts.storageGB && facts.storageGB + " GB", facts.batteryHealthPercent !== undefined && facts.batteryHealthPercent + "% battery health"]
      .filter(Boolean).join(" · "),
    faults: "Faults: " + (facts.faults.join(", ") || "None reported"),
    date: "Advertised " + link.advertised.toLocaleDateString("en-GB", { timeZone: "Africa/Lagos", dateStyle: "medium" }),
    warning: "Check availability on Neo", url: link.url,
  };
  return { upload, text, until: link.validUntil.getTime() };
}

// Keep the image in memory only. A second checked gesture is needed to download or share.
export const cardControls = (csrf: string) => `
  <section id="item-card" data-proof="${csrf}">
    <button type="button" class="secondary" id="prepare-card" disabled>Prepare card</button>
    <p role="status" id="card-message"></p>
    <div hidden id="prepared-card">
      <canvas width="1080" height="1350" style="width:100%;height:auto" role="img"></canvas>
      <details style="margin:12px 0;overflow-wrap:anywhere"><summary>Card details</summary><p></p></details>
      <button type="button" class="primary" id="save-card">Download card</button>
      <button type="button" class="secondary" id="send-card" hidden>Share card</button>
    </div>
  </section>
  <script>
  (() => {
    const byId = id => document.getElementById(id);
    const root = byId("item-card"), prepare = byId("prepare-card"), preview = byId("prepared-card");
    const save = byId("save-card"), send = byId("send-card"), message = byId("card-message");
    const canvas = preview.querySelector("canvas"), summary = preview.querySelector("p");
    let epoch = 0, timer, current, objectUrl;
    function clear(note = "") {
      epoch++;
      clearTimeout(timer);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = current = undefined;
      preview.hidden = true;
      canvas.width = 1080;
      canvas.removeAttribute("aria-label");
      summary.textContent = "";
      message.textContent = note;
      prepare.hidden = prepare.disabled = false;
    }
    async function post(card, fields = {}) {
      const response = await fetch(location.pathname, { method: "POST", cache: "no-store", redirect: "error",
        body: new URLSearchParams({ csrf: root.dataset.proof, card, ...fields }) });
      if (!response.ok) throw Error();
      return response.json();
    }
    function draw(image, text) {
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fbfcf8";
      ctx.fillRect(0, 0, 1080, 1350);
      function line(value, y, font, color, limit, step) {
        ctx.font = font;
        ctx.fillStyle = color;
        let row = "";
        for (const word of value.split(" ")) {
          if (ctx.measureText(word).width > 952) throw Error();
          const next = row ? row + " " + word : word;
          if (ctx.measureText(next).width <= 952) { row = next; continue; }
          if (--limit < 1) throw Error();
          ctx.fillText(row, 64, y);
          row = word;
          y += step;
        }
        ctx.fillText(row, 64, y);
      }
      const ink = "#17211c", green = "#176b45";
      line("Neo Commerce", 80, "bold 46px sans-serif", green, 1);
      line(text.date, 134, "32px sans-serif", ink, 1);
      const scale = Math.min(952 / image.width, 530 / image.height);
      const w = image.width * scale, h = image.height * scale;
      ctx.drawImage(image, (1080-w)/2, 166+(530-h)/2, w, h);
      line(text.title, 765, "bold 56px sans-serif", ink, 2, 62);
      line(text.price, 919, "bold 72px sans-serif", green, 1);
      line(text.details, 983, "38px sans-serif", ink, 2, 45);
      line(text.faults, 1092, "36px sans-serif", ink, 2, 43);
      line(text.warning, 1220, "bold 42px sans-serif", green, 1);
      const split = text.url.indexOf("/i/") + 3;
      line(text.url.slice(0, split), 1270, "34px monospace", ink, 1);
      line(text.url.slice(split), 1312, "34px monospace", ink, 1);
    }
    const unavailable = "Card unavailable. Reopen your item and try again.";
    function assertCurrent(id, expires) {
      if (id !== epoch || document.hidden || performance.now() >= expires) throw Error();
    }
    async function check(id, card) {
      const started = performance.now();
      const result = await post("check", card.target);
      card.expires = Math.min(card.expires, started + result.remaining);
      assertCurrent(id, card.expires);
    }
    prepare.disabled = false;
    prepare.onclick = async () => {
      clear("Preparing your card…");
      prepare.disabled = true;
      const id = epoch, started = performance.now();
      try {
        const data = await post("prepare");
        const expires = started + data.remaining;
        assertCurrent(id, expires);
        const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data.photo), c => c.charCodeAt(0))], {type:data.type}));
        try {
          assertCurrent(id, expires);
          draw(image, data.text);
        } finally { image.close(); }
        const png = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
        if (!png) throw Error();
        const file = new File([png], "neo-item.png", {type:"image/png"});
        const card = { file, target: data.target, expires };
        await check(id, card);
        current = card;
        summary.textContent = Object.values(data.text).join(" · ");
        canvas.setAttribute("aria-label", summary.textContent);
        prepare.hidden = true;
        preview.hidden = false;
        send.hidden = !navigator.canShare?.({ files: [file] });
        save.disabled = send.disabled = false;
        message.textContent = "Review the card before sharing.";
        function expire() {
          if (id !== epoch) return;
          const remaining = card.expires - performance.now();
          if (remaining <= 0) clear(unavailable);
          else timer = setTimeout(expire, Math.min(2147483647, remaining));
        }
        expire();
      } catch { if (id === epoch) clear(unavailable); }
    };
    async function deliver(share) {
      const id = epoch, card = current;
      if (!card) return;
      save.disabled = send.disabled = true;
      try {
        await check(id, card);
        if (share) {
          if (!navigator.userActivation.isActive) {
            message.textContent = "Tap Share card again.";
            return;
          }
          await navigator.share({files:[card.file]});
        } else {
          const a = document.createElement("a");
          a.href = objectUrl = URL.createObjectURL(card.file);
          a.download = card.file.name;
          a.click();
          setTimeout(() => { if (id === epoch) clear(); }, 0);
        }
      } catch (error) {
        if (id === epoch) clear(error.name === "AbortError" ? "Sharing cancelled." : unavailable);
      } finally { if (id === epoch) save.disabled = send.disabled = false; }
    }
    save.onclick = () => deliver(false);
    send.onclick = () => deliver(true);
    byId("copy-link").addEventListener("submit", () => clear());
    document.addEventListener("visibilitychange", () => { if (document.hidden) clear(); });
    addEventListener("pagehide", () => clear());
  })();
  </script>`;
