import { PLACE_PREFIX, placeLabel, ROLE_PREFIX, readLabels } from "../github/names.ts";
import { NAME_IN_A_LABEL } from "../host/config.ts";
import { settingsOf } from "../host/settings.ts";
import { type CapacityFacts, localConfiguration } from "./capacity.ts";

export async function admissionOf(labels: readonly string[], local: CapacityFacts) {
	const named = (prefix: string) => labels.filter((label) => label.toLowerCase().startsWith(prefix));
	const roles = named(ROLE_PREFIX);
	if (roles.length > 1) {
		return "conflicting-roles";
	}
	if (named(PLACE_PREFIX).length > 1) {
		return "conflicting-places";
	}
	if (roles[0]?.length === ROLE_PREFIX.length) {
		return "unsupported-role";
	}
	let parsed: ReturnType<typeof readLabels>;
	try {
		parsed = readLabels(labels);
	} catch {
		return "unsupported-role";
	}
	if (parsed.stop) {
		return "stopped";
	}
	if (parsed.needsOwner) {
		return "held";
	}
	if (parsed.place === undefined) {
		return "no-place";
	}
	if (!NAME_IN_A_LABEL.test(parsed.place)) {
		return "invalid-place";
	}
	const config = await localConfiguration(local);
	if (!config) {
		return "unknown-configuration";
	}
	const { machine } = settingsOf(config, { machine: undefined, places: undefined }, local);
	return machine.places.some((place) => labels.includes(placeLabel(place))) ? "served" : "unserved-place";
}
