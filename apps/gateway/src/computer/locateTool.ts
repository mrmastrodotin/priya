/**
 * locateOnScreen: map one named control to pixel coordinates in the CURRENT
 * screenshot, so the agent never has to guess a click point.
 *
 * This exists because batching was measured to fail: asking the vision model
 * for three controls at once returned 1/3, while one query per control gave
 * 1-3 px accuracy on 2/3 at ~0.66 s each (see .docs/19-lfm3-vision.md).
 *
 * It is read-only. It performs no input, grants no approval, and never scales
 * coordinates itself beyond the model's own 0-1000 grid -> capture pixels
 * conversion. The capture-to-screen scaling stays in the computer provider.
 */
import { locateControl } from "../agent/vision.js";
import type { ToolDef } from "../tools/registry.js";

export function createScreenLocateTool(): ToolDef {
  return {
    name: "locateOnScreen",
    description: "Find the pixel centre of ONE named control in the current screenshot (read-only, performs no input). Call this before clicking, then pass the returned x,y unchanged to mcp.computer.computer.",
    argsSchema: '{"label": string}',
    timeoutMs: 60_000,
    run: async (args, context) => {
      const observation = context?.turn?.observation;
      if (!observation) return "ERROR: No screenshot yet. Call mcp.computer.computer with action get_screenshot first.";
      if (observation.mimeType !== "image/png") return "ERROR: The current observation is not a PNG screenshot.";
      const label = typeof args.label === "string" ? args.label.trim() : "";
      if (!label) return 'ERROR: label is required, for example {"label": "Settings button"}.';
      if (label.length > 120) return "ERROR: label is too long; give a short visible control name.";
      try {
        const found = await locateControl(
          { data: observation.data, mimeType: observation.mimeType, width: observation.width, height: observation.height },
          label,
          context,
        );
        if (!found) return `ERROR: Could not locate "${label}" in the current screenshot. Take a fresh screenshot, or describe the control more specifically.`;
        return JSON.stringify({
          label: found.label, x: found.x, y: found.y,
          image: { width: observation.width, height: observation.height },
          coordinateSpace: "image",
          note: "Pass these exact integers to mcp.computer.computer. Do not rescale them; the provider maps image pixels to screen pixels.",
        });
      } catch (error) {
        return `ERROR: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
  };
}
