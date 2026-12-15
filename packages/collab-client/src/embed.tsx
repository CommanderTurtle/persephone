import { startCollabWithCapability as start } from "../upstream/src/embed";
import { enhanceTranscript } from "./transcript";
import "./transcript.css";

export function startCollabWithCapability(...[container, capability, onDispose, options]: Parameters<typeof start>) {
  const controller = new AbortController();
  const dispose = start(container, capability, () => {
    controller.abort();
    onDispose();
  }, options);
  try {
    enhanceTranscript(container, controller.signal);
  } catch {
    // Optional formatting must never prevent a View or Control launch.
    controller.abort();
  }
  return () => {
    controller.abort();
    dispose();
  };
}
