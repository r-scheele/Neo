import {
  createToolcraftPngExportCanvas,
  shouldIncludeToolcraftPreviewBackground,
} from "@/toolcraft/runtime";
import {
  ToolcraftApp,
  type ToolcraftPanelActionHandler,
} from "@/toolcraft/runtime/react";

import { appSchema } from "../app/app-schema";
import {
  drawNeoReferenceExport,
  NeoReferenceRenderer,
} from "../app/neo-reference-renderer";
import { getNeoReferencePage, getNeoReferenceState } from "../app/neo-reference-data";

function colorValue(value: unknown, fallback: string): string {
  if (typeof value === "string") {
    return value;
  }

  if (value && typeof value === "object" && "hex" in value) {
    const hex = (value as { hex?: unknown }).hex;
    return typeof hex === "string" ? hex : fallback;
  }

  return fallback;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");

  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

const handlePanelAction: ToolcraftPanelActionHandler = async ({
  action,
  reportProgress,
  state,
}) => {
  if (action.value !== "export-png") {
    return;
  }

  reportProgress(0.2);

  const page = getNeoReferencePage(state.values["reference.page"]);
  const referenceState = getNeoReferenceState(state.values["reference.state"]);
  const format =
    state.values["export.image.format"] === "jpg" ? "jpg" : "png";
  const includeBackground = shouldIncludeToolcraftPreviewBackground({ state });
  const background = colorValue(state.values["appearance.background"], "#f6f3ee");
  const canvas = createToolcraftPngExportCanvas({
    background,
    includeBackground,
    resolution:
      typeof state.values["export.image.resolution"] === "string"
        ? state.values["export.image.resolution"]
        : undefined,
    state,
    render: ({ context, cssHeight, cssWidth }) => {
      drawNeoReferenceExport({
        context,
        cssHeight,
        cssWidth,
        page,
        referenceState,
      });
    },
  });

  reportProgress(0.7);

  const mimeType = format === "jpg" ? "image/jpeg" : "image/png";
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => {
      if (!result) {
        reject(new Error("Neo reference export failed."));
        return;
      }

      resolve(result);
    }, mimeType);
  });

  reportProgress(0.95);
  downloadBlob(blob, `neo-ui-reference-${page.id}.${format}`);
};

export function AppHome(): React.JSX.Element {
  return (
    <ToolcraftApp
      canvasContent={<NeoReferenceRenderer />}
      className="h-dvh min-h-dvh"
      onPanelAction={handlePanelAction}
      renderDefaultCanvasMedia={false}
      schema={appSchema}
    />
  );
}
