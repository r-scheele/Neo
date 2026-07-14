import { defineToolcraft } from "@/toolcraft/runtime";

import { neoReferencePages, neoReferenceStates } from "./neo-reference-data";

export const appSchema = defineToolcraft({
  canvas: {
    enabled: true,
    size: { height: 900, unit: "px", width: 1200 },
    sizing: { mode: "editable-output" },
    upload: false,
  },
  export: {
    png: {
      background: "include",
    },
  },
  panels: {
    controls: {
      sections: [
        {
          controls: {
            page: {
              defaultValue: "dispute-intake",
              label: "Page",
              options: neoReferencePages.map((page) => ({
                label: page.label,
                value: page.id,
              })),
              performanceReason:
                "Switching pages changes a small DOM reference composition.",
              performanceRole: "responsiveness",
              target: "reference.page",
              type: "select",
            },
            state: {
              defaultValue: "pending-payment",
              label: "State",
              options: neoReferenceStates.map((state) => ({
                label: state.label,
                value: state.id,
              })),
              performanceReason:
                "State changes update a small coded UI note and status styling.",
              performanceRole: "responsiveness",
              target: "reference.state",
              type: "select",
            },
            scale: {
              defaultValue: 1,
              label: "Scale",
              max: 1.1,
              min: 0.9,
              performanceReason:
                "Scale changes the coded phone reference size during review and is treated as a small preview workload.",
              performanceRole: "workload",
              step: 0.05,
              target: "reference.scale",
              type: "slider",
            },
          },
          title: "Reference",
        },
        {
          controls: {
            includeBackground: {
              defaultValue: true,
              label: "Include",
              performanceReason:
                "Background inclusion toggles preview/export background only.",
              performanceRole: "responsiveness",
              target: "export.includeBackground",
              type: "switch",
            },
            background: {
              defaultValue: "#f6f3ee",
              label: false,
              performanceReason:
                "Background color repaints a static DOM reference surface.",
              performanceRole: "responsiveness",
              target: "appearance.background",
              type: "color",
            },
          },
          layoutGroups: [
            {
              columns: 2,
              controls: ["includeBackground", "background"],
              layout: "inline",
            },
          ],
          title: "Background",
        },
        {
          controls: {
            imageFormat: {
              defaultValue: "png",
              label: "Format",
              options: [
                { label: "PNG", value: "png" },
                { label: "JPG", value: "jpg" },
              ],
              performanceReason:
                "Format affects export encoding but not live preview workload.",
              performanceRole: "responsiveness",
              target: "export.image.format",
              type: "select",
            },
            imageResolution: {
              defaultValue: "4k",
              label: "Resolution",
              options: [
                { label: "2K", value: "2k" },
                { label: "4K", value: "4k" },
                { label: "8K", value: "8k" },
              ],
              performanceReason:
                "Resolution changes generated PNG pixel dimensions.",
              performanceRole: "workload",
              target: "export.image.resolution",
              type: "select",
            },
          },
          layoutGroups: [
            {
              columns: 2,
              controls: ["imageFormat", "imageResolution"],
              layout: "inline",
            },
          ],
          title: "Image Export",
        },
        {
          controls: {
            exportActions: {
              actions: [
                {
                  icon: "upload-simple",
                  label: "Export PNG",
                  value: "export-png",
                },
              ],
              target: "export.actions",
              type: "panelActions",
            },
          },
          title: "Export",
        },
      ],
      title: "Neo UI Reference",
    },
  },
  toolbar: {
    history: true,
    radar: true,
    zoom: true,
  },
});
