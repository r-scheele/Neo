import { resetWhatsAppLab, startWhatsAppLab } from "../src/shared/whatsapp-lab";

const resetOnly = process.argv.includes("--reset-only");
const preserve = process.argv.includes("--preserve");

if (resetOnly && preserve) throw new Error("Use either --reset-only or --preserve, not both.");

if (resetOnly) {
  await resetWhatsAppLab();
  console.log("Neo WhatsApp Lab reset complete.");
} else {
  const lab = await startWhatsAppLab({ reset: !preserve });
  console.log(`Neo WhatsApp Lab: ${lab.url}`);
  console.log(`Neo runtime: ${lab.appUrl}`);
  const close = async () => {
    await lab.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());
}
