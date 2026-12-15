import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { getModelRoleConfig } from "../_shared/model-roles";
import { registerAudioInput } from "./audio";

export default function audioInput(pi: ExtensionAPI) {
	registerAudioInput(pi, {
		dir: join(getAgentDir(), "audio-input"),
		transcriberRole: () => getModelRoleConfig("audio"),
	});
}
