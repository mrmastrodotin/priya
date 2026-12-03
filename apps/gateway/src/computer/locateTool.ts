/**
 * locateOnScreen: map one named control to pixel coordinates in the CURRENT
 * screenshot, so the agent never has to guess a click point.
 *
 * This exists because batching was measured to fail: asking the vision model
 * for three controls at once returned 1/3, while one query per control gave
 * 1-3 px accuracy on 2/3 at ~0.66 s each (see .docs/19-lfm3-vision.md).
 *
 * Every result is bound to the capture it came from. A window move, resolution
 * change, popup, or any new screenshot makes the old coordinates stale, and a
 * stale coordinate is refused instead of clicking wherever the target used to be.
 *
 * It is read-only. It performs no input and grants no approval. The only scaling
 * is the model's own 0-1000 grid -> capture pixels; capture-to-screen scaling
 * stays in the computer provider.
 */
import { locateControl } from "../agent/vision.js";
import type { ToolDef } from "../tools/registry.js";
import { ensureCaptureId } from "./capture.js";

interface GroundedTarget {
  captureId: string;
  capturedAt: number;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  coordinateSpace: "capturePixels";
}

export function createScreenLocateTool(): ToolDef {
  return {
    name: "locateOnScreen",
    description: "Find the pixel centre of ONE named control in the current screenshot (read-only, performs no input). Call this before clicking, then pass the returned x,y unchanged to mcp.computer.computer.",
    argsSchema: '{"label": string}',
    timeoutMs: 60_000,
    run: async (args, context) => {
      const observation = context?.turn?.observation;
      if (!observation || !context?.turn) return "ERROR: No screenshot yet. Call mcp.computer.computer with action get_screenshot first.";
      if (observation.mimeType !== "image/png") return "ERROR: The current observation is not a PNG screenshot.";
      const label = typeof args.label === "string" ? args.label.trim() : "";
      if (!label) return 'ERROR: label is required, for example {"label": "Settings button"}.';
      if (label.length > 120) return "ERROR: label is too long; give a short visible control name.";
      const { captureId, capturedAt } = ensureCaptureId(context.turn);
      try {
        const found = await locateControl(
          { data: observation.data, mimeType: observation.mimeType, width: observation.width, height: observation.height },
          label,
          context,
        );
        if (!found) return `ERROR: Could not locate "${label}" in the current screenshot. Take a fresh screenshot, or describe the control more specifically.`;
        // The screenshot can be replaced while the model call is in flight.
        if (ensureCaptureId(context.turn).captureId !== captureId) {
          return "ERROR: The screenshot changed while locating that control, so the coordinates are stale and were discarded. Take a fresh screenshot and locate it again.";
        }
        const grounded: GroundedTarget = {
          captureId, capturedAt, label: found.label,
          x: found.x, y: found.y, width: observation.width, height: observation.height,
          coordinateSpace: "capturePixels",
        };
        return JSON.stringify({
          ...grounded,
          note: "Pass x,y unchanged to mcp.computer.computer, and only while captureId still matches. Do not rescale; the provider maps image pixels to screen pixels.",
        });
      } catch (error) {
        return `ERROR: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
  };
}
