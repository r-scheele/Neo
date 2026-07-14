import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { appPerformance } from "../src/app/app-performance";
import {
  expectToolcraftProductObservableToChange,
  getToolcraftProductObservableSnapshot,
} from "./product-observable-helpers";
import {
  dragToolcraftSliderByLabel,
  dragToolcraftSliderToValue,
  dragToolcraftSliderToPerformanceStressValue,
  expectToolcraftCanvasViewportStable,
  expectToolcraftScenarioPerformanceBudget,
  getToolcraftFieldByLabel,
  getToolcraftPerformanceStressValue,
  measureToolcraftInteraction,
  waitForToolcraftAnimationFrames,
} from "./performance-helpers";

async function chooseSelect(page: Page, label: string, option: string): Promise<void> {
  const field = await getToolcraftFieldByLabel(page, label);
  const optionName = new RegExp(`^${option}$`);

  await field.getByRole("combobox").first().click();
  await page.locator('[data-slot="select-item"]').filter({ hasText: optionName }).first().click();
  await expect(field.getByRole("combobox").first()).toContainText(option);
}

async function exportReference(page: Page) {
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export PNG" }).click();
  return downloadPromise;
}

async function getDecodedImageSize(
  page: Page,
  path: string,
): Promise<{ height: number; width: number }> {
  const encoded = readFileSync(path).toString("base64");

  return page.evaluate(async (base64) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);

    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }

    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const size = {
      height: bitmap.height,
      width: bitmap.width,
    };

    bitmap.close();

    return size;
  }, encoded);
}

test("browser: Neo UI reference opens as coded Toolcraft product", async ({ page }) => {
  await page.goto("/");

  await expect(page.locator('[data-slot="toolcraft-runtime-app"]')).toBeVisible();
  await expect(page.getByRole("application", { name: "Canvas viewport" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Dispute intake" })).toBeVisible();
  await expect(page.getByText("Start the phase UI in Toolcraft first")).toBeVisible();
  await expect(page.getByRole("button", { name: /Play playback|Pause playback/ })).toHaveCount(0);
});

test("browser: reference page selection changes coded output", async ({ page }) => {
  await page.goto("/");

  await expectToolcraftProductObservableToChange(
    page,
    async () => chooseSelect(page, "Page", "Group deal"),
    { selector: "[data-toolcraft-product-output]" },
  );

  await expect(page.getByText("Solar Flood Light 100W")).toBeVisible();
});

test("browser: reference state selection changes coded output", async ({ page }) => {
  await page.goto("/");

  await expectToolcraftProductObservableToChange(
    page,
    async () => chooseSelect(page, "State", "Delivered"),
    { selector: "[data-toolcraft-product-output]" },
  );

  await expect(page.getByText("Delivered").last()).toBeVisible();
});

test("browser: reference scale slider changes coded output", async ({ page }) => {
  await page.goto("/");

  await expectToolcraftProductObservableToChange(
    page,
    async () => dragToolcraftSliderToValue(page, "Scale", 1.1),
    { selector: ".neo-ref-device-scale" },
  );
});

test("browser: background color changes coded output", async ({ page }) => {
  await page.goto("/");

  const input = page.getByLabel(/background hex/i);

  await expectToolcraftProductObservableToChange(
    page,
    async () => {
      await input.fill("#E8F5EC");
      await input.press("Enter");
    },
    { selector: "[data-toolcraft-product-output]" },
  );
});

test("browser: background include controls preview and export background", async ({ page }) => {
  await page.goto("/");

  const before = await getToolcraftProductObservableSnapshot(page, {
    selector: "[data-toolcraft-product-output]",
  });
  const includeField = await getToolcraftFieldByLabel(page, "Include");

  await includeField.getByRole("switch").click();

  await expect
    .poll(() =>
      getToolcraftProductObservableSnapshot(page, {
        selector: "[data-toolcraft-product-output]",
      }),
    )
    .not.toBe(before);
});

test("browser: image export format changes exported file type", async ({ page }) => {
  await page.goto("/");
  await chooseSelect(page, "Format", "JPG");

  const download = await exportReference(page);

  expect(download.suggestedFilename()).toMatch(/\.jpg$/);
});

test("browser: image export resolution changes exported dimensions", async ({ page }) => {
  await page.goto("/");
  await chooseSelect(page, "Format", "PNG");

  const expectedLongEdges = [
    { label: "2K", value: 2048 },
    { label: "4K", value: 4096 },
    { label: "8K", value: 8192 },
  ];

  for (const { label, value } of expectedLongEdges) {
    await chooseSelect(page, "Resolution", label);

    const download = await exportReference(page);
    const path = await download.path();

    expect(path).toBeTruthy();

    const bitmap = await getDecodedImageSize(page, path ?? "");

    expect(bitmap.width).toBe(value);
    expect(bitmap.height).toBe(Math.round(value * 0.75));
  }
});

test("browser: export action creates reference image bytes", async ({ page }) => {
  await page.goto("/");

  const download = await exportReference(page);
  const path = await download.path();

  expect(path).toBeTruthy();
  expect(readFileSync(path ?? "").byteLength).toBeGreaterThan(1024);
});

test("browser perf: preview render stays under budget", async ({ page }) => {
  await page.goto("/");

  const result = await measureToolcraftInteraction(page, async () => {
    await waitForToolcraftAnimationFrames(page, 8);
  });

  expectToolcraftScenarioPerformanceBudget(result, appPerformance, "preview-render");
  await expect(page.locator("[data-toolcraft-product-output]")).toBeVisible();
});

test("browser perf: reference page change stays responsive", async ({ page }) => {
  await page.goto("/");

  const result = await measureToolcraftInteraction(page, async () => {
    const field = await getToolcraftFieldByLabel(page, "Page");

    await field.getByRole("combobox").first().click();
    await page
      .locator('[data-slot="select-item"]')
      .filter({ hasText: /^Group deal$/ })
      .first()
      .click();
  });

  expectToolcraftScenarioPerformanceBudget(result, appPerformance, "reference-page-change");
  await expect(page.locator("[data-toolcraft-product-output]")).toBeVisible();
});

test("browser perf: reference state change stays responsive", async ({ page }) => {
  await page.goto("/");

  const result = await measureToolcraftInteraction(page, async () => {
    const field = await getToolcraftFieldByLabel(page, "State");

    await field.getByRole("combobox").first().click();
    await page
      .locator('[data-slot="select-item"]')
      .filter({ hasText: /^Delivered$/ })
      .first()
      .click();
  });

  expectToolcraftScenarioPerformanceBudget(result, appPerformance, "reference-state-change");
  await expect(page.locator("[data-toolcraft-product-output]")).toBeVisible();
});

test("browser perf: reference scale drag stays responsive", async ({ page }) => {
  await page.goto("/");

  const result = await measureToolcraftInteraction(page, async () => {
    await dragToolcraftSliderByLabel(page, "Scale", 1);
    await dragToolcraftSliderToPerformanceStressValue(
      page,
      "Scale",
      appPerformance,
      "reference-scale-drag",
    );
  });

  expectToolcraftScenarioPerformanceBudget(result, appPerformance, "reference-scale-drag");
  await expect(page.locator("[data-toolcraft-product-output]")).toBeVisible();
});

test("browser perf: background include change stays responsive", async ({ page }) => {
  await page.goto("/");
  const includeField = await getToolcraftFieldByLabel(page, "Include");

  const result = await measureToolcraftInteraction(page, async () => {
    await includeField.getByRole("switch").click();
  });

  expectToolcraftScenarioPerformanceBudget(
    result,
    appPerformance,
    "background-include-change",
  );
  await expect(page.locator("[data-toolcraft-product-output]")).toBeVisible();
});

test("browser perf: background color change stays responsive", async ({ page }) => {
  await page.goto("/");
  const input = page.getByLabel(/background hex/i);

  const result = await measureToolcraftInteraction(page, async () => {
    await input.fill("#E8F5EC");
    await input.press("Enter");
  });

  expectToolcraftScenarioPerformanceBudget(
    result,
    appPerformance,
    "background-color-change",
  );
  await expect(page.locator("[data-toolcraft-product-output]")).toBeVisible();
});

test("browser perf: image format change stays responsive", async ({ page }) => {
  await page.goto("/");

  const result = await measureToolcraftInteraction(page, async () => {
    const field = await getToolcraftFieldByLabel(page, "Format");

    await field.getByRole("combobox").first().click();
    await page
      .locator('[data-slot="select-item"]')
      .filter({ hasText: /^JPG$/ })
      .first()
      .click();
  });

  expectToolcraftScenarioPerformanceBudget(result, appPerformance, "image-format-change");
  await expect(page.locator("[data-toolcraft-product-output]")).toBeVisible();
});

test("browser perf: image resolution change stays responsive", async ({ page }) => {
  await page.goto("/");

  const stressResolution = getToolcraftPerformanceStressValue<string>(
    appPerformance,
    "image-resolution-change",
  );

  const result = await measureToolcraftInteraction(page, async () => {
    const field = await getToolcraftFieldByLabel(page, "Resolution");

    await field.getByRole("combobox").first().click();
    await page
      .locator('[data-slot="select-item"]')
      .filter({ hasText: stressResolution === "8k" ? /^8K$/ : /^2K$/ })
      .first()
      .click();
  });

  expectToolcraftScenarioPerformanceBudget(result, appPerformance, "image-resolution-change");
  await expect(page.locator("[data-toolcraft-product-output]")).toBeVisible();
});

test("browser perf: viewport stays stable", async ({ page }) => {
  await page.goto("/");

  const result = await expectToolcraftCanvasViewportStable(page, async () => {
    await waitForToolcraftAnimationFrames(page, 4);
  });

  expectToolcraftScenarioPerformanceBudget(result, appPerformance, "viewport-stability");
  await expect(page.locator("[data-toolcraft-product-output]")).toBeVisible();
});

test("browser perf: image export resolution stays under budget", async ({ page }) => {
  await page.goto("/");

  const stressResolution = getToolcraftPerformanceStressValue<string>(
    appPerformance,
    "image-export-resolution",
  );

  await chooseSelect(page, "Format", "PNG");
  await chooseSelect(page, "Resolution", stressResolution === "8k" ? "8K" : "2K");

  const result = await measureToolcraftInteraction(page, async () => {
    const download = await exportReference(page);
    await download.path();
  });

  expectToolcraftScenarioPerformanceBudget(
    result,
    appPerformance,
    "image-export-resolution",
  );
  await expect(page.locator("[data-toolcraft-product-output]")).toBeVisible();
});
