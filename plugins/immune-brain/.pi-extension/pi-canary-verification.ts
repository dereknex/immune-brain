export {
	VERIFICATION_DESCRIPTOR_CONTRACT,
	VERIFICATION_SHORTHAND_DEFAULTS,
	parseVerificationDescriptor,
	expandVerificationShorthand,
	canonicalDescriptorBytes,
	VerificationDescriptorError,
	VERIFICATION_DESCRIPTOR_BOUNDS,
	type VerificationDescriptor,
} from "../runtime/verification_descriptor";
export {
	resolveVerificationCommand,
	assertCommandIdentity,
	runFixedVerification,
	findingsDigest,
	VerificationAbortedError,
	type FrozenCommand,
} from "../runtime/assurance/verification";
