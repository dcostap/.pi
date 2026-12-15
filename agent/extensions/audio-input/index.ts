import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { registerAudioInput } from "./audio";
import { registerRecording } from "./recording";

export default function audioInput(pi: ExtensionAPI) {
	const dir = join(getAgentDir(), "audio-input");
	const lastRecording = registerRecording(pi, dir);
	registerAudioInput(pi, { dir, lastRecording });
}
