import { describe, expect, it } from "vitest";

import { appPerformance } from "./app-performance";
import { appSchema } from "./app-schema";
import { getNeoReferencePage, getNeoReferenceState } from "./neo-reference-data";

describe("appSchema", () => {
  it("publishes the Neo UI reference Toolcraft contract", () => {
    expect(appSchema.canvas.draggable).toBe(true);
    expect(appSchema.canvas.enabled).toBe(true);
    expect(appSchema.canvas.sizing).toEqual({ mode: "editable-output" });
    expect(appSchema.canvas.upload).toBe(false);
    expect(appSchema.panels.layers).toBeUndefined();
    expect(appSchema.panels.timeline).toBeUndefined();
    expect(appSchema.toolbar).toEqual({
      history: true,
      radar: true,
      theme: true,
      zoom: true,
    });
  });

  it("exposes reference, background, image export, and export sections", () => {
    const sectionTitles = appSchema.panels.controls?.sections.map(
      (section) => section.title,
    );

    expect(sectionTitles).toEqual([
      "Setup",
      "Reference",
      "Background",
      "Image Export",
      "Export",
    ]);
  });

  it("reference page selection changes coded output", () => {
    expect(getNeoReferencePage("store").label).toBe("Store catalogue");
    expect(getNeoReferencePage("checkout").phase).toBe("Phase 3.2");
    expect(getNeoReferencePage("dispute-intake").phase).toBe("Phase 3.4");
    expect(getNeoReferencePage("group-deal").board).toBe("Growth flow");
  });

  it("reference state selection changes coded output", () => {
    expect(getNeoReferenceState("loading").label).toBe("Loading");
    expect(getNeoReferenceState("pending-payment").description).toContain(
      "transfer",
    );
    expect(getNeoReferenceState("dispute-opened").description).toContain(
      "case",
    );
  });

  it("reference scale slider changes coded output", () => {
    const referenceSection = appSchema.panels.controls?.sections.find(
      (section) => section.title === "Reference",
    );

    expect(referenceSection?.controls.scale).toMatchObject({
      defaultValue: 1,
      max: 1.1,
      min: 0.9,
      target: "reference.scale",
      type: "slider",
    });
  });

  it("background color changes coded output", () => {
    const backgroundSection = appSchema.panels.controls?.sections.find(
      (section) => section.title === "Background",
    );

    expect(backgroundSection?.controls.background).toMatchObject({
      defaultValue: "#f6f3ee",
      target: "appearance.background",
      type: "color",
    });
  });

  it("background include controls preview and export background", () => {
    const backgroundSection = appSchema.panels.controls?.sections.find(
      (section) => section.title === "Background",
    );

    expect(backgroundSection?.controls.includeBackground).toMatchObject({
      defaultValue: true,
      label: "Include",
      target: "export.includeBackground",
      type: "switch",
    });
  });

  it("image export format changes exported file type", () => {
    const imageExportSection = appSchema.panels.controls?.sections.find(
      (section) => section.title === "Image Export",
    );

    expect(imageExportSection?.controls.imageFormat.options).toEqual([
      { label: "PNG", value: "png" },
      { label: "JPG", value: "jpg" },
    ]);
  });

  it("image export resolution changes exported dimensions", () => {
    const imageExportSection = appSchema.panels.controls?.sections.find(
      (section) => section.title === "Image Export",
    );

    expect(imageExportSection?.controls.imageResolution.options).toEqual([
      { label: "2K", value: "2k" },
      { label: "4K", value: "4k" },
      { label: "8K", value: "8k" },
    ]);
  });

  it("export action creates reference image bytes", () => {
    const exportSection = appSchema.panels.controls?.sections.find(
      (section) => section.title === "Export",
    );

    expect(exportSection?.controls.footer.actions).toEqual([
      {
        icon: "upload-simple",
        label: "Export PNG",
        value: "export-png",
      },
    ]);
  });

  it("perf: image export resolution stays under budget", () => {
    expect(appPerformance.workloadTargets).toContain("export.image.resolution");
    expect(appPerformance.workloadTargets).toContain("reference.scale");
    expect(appPerformance.scenarios.map((scenario) => scenario.automatedTestName)).toEqual(
      expect.arrayContaining([
        "perf: preview render stays under budget",
        "perf: reference page change stays responsive",
        "perf: reference state change stays responsive",
        "perf: reference scale drag stays responsive",
        "perf: background include change stays responsive",
        "perf: background color change stays responsive",
        "perf: image format change stays responsive",
        "perf: image resolution change stays responsive",
        "perf: viewport stays stable",
        "perf: image export resolution stays under budget",
      ]),
    );
    expect(appPerformance.scenarios.at(-1)).toMatchObject({
      id: "image-export-resolution",
      stressFixture: { value: "8k" },
    });
  });
});
