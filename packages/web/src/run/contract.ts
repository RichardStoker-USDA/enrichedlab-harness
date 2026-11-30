import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const safeId = z
	.string()
	.min(1)
	.refine((id) => {
		if (id === "." || id === ".." || /[\x00-\x1f\x7f/\\]/.test(id)) return false;
		try {
			encodeURIComponent(id);
			return true;
		} catch {
			return false;
		}
	}, "Invalid run id");
const label = z.string().min(1).max(2000);
const optionalText = z.string().optional();
export const SAFE_PREVIEW_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
export const TERMINAL_STATUSES = new Set(["finished", "failed", "stopped"]);
const budgetGrantSchema = z.object({ path: z.string(), unit: z.literal("minutes") });
const steeringSchema = z.unknown().optional().transform((raw) => {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	const budget = budgetGrantSchema.safeParse(rec.budget);
	return {
		messages: typeof rec.messages === "boolean" ? rec.messages : undefined,
		stop: typeof rec.stop === "boolean" ? rec.stop : undefined,
		budget: budget.success ? budget.data : undefined,
	};
});
const runFields = {
	session: z.string(), title: optionalText,
	status: z.enum(["running", "waiting", "idle", "finished", "failed", "stopped"]),
	waiting: z.object({ text: optionalText }).optional(),
	events: z.number().int().nonnegative().optional(),
	"x-steering": steeringSchema,
};
const contractRunSchema = z.object({ id: z.string().min(1), ...runFields });
export const runSchema = z.object({ id: safeId, ...runFields });
export type Run = z.infer<typeof runSchema>;
const listedRuns = z.array(contractRunSchema).transform(items => items.filter(item => safeId.safeParse(item.id).success) as Run[]);
const cursor = z.string().nullable();
export const runPage = z.union([
	z.object({ runs: listedRuns, next: cursor }),
	z.object({ data: listedRuns, next: cursor.optional() }).transform(page => ({ runs: page.data, next: page.next ?? null })),
]);

function deepEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
	}
	const oa = a as Record<string, unknown>, ob = b as Record<string, unknown>;
	const ka = Object.keys(oa), kb = Object.keys(ob);
	return ka.length === kb.length && ka.every(k => Object.prototype.hasOwnProperty.call(ob, k) && deepEqual(oa[k], ob[k]));
}

export function sameEvent(a: RunEvent, b: RunEvent): boolean {
	return a.v === b.v && a.seq === b.seq && a.time === b.time && a.kind === b.kind && deepEqual(a.data, b.data);
}

type ReadRequest = (url: string, options: RequestInit) => Promise<Response>;
export async function readRunLog(base: string, options: RequestInit, read: ReadRequest = fetch) {
	const response = await read(base + "/log", options);
	if (!response.ok) throw Error("The lab could not open this run for your account.");
	return z.array(eventSchema).max(20000).parse(await response.json());
}

export async function readDeliveryView(
	summary: Run,
	options: RequestInit,
	read: ReadRequest = fetch,
	prior: readonly RunEvent[] = [],
) {
	const entries = await readRunLog(runPath(summary.id), options, read);
	if (summary.events !== undefined) {
		if (TERMINAL_STATUSES.has(summary.status)) {
			if (entries.length !== summary.events) throw Error("The run log length does not match the finished run record.");
		} else if (entries.length < summary.events) {
			throw Error("The run log is missing recorded events.");
		}
	}
	if (prior.length > entries.length) throw Error("The run log is shorter than the already observed history.");
	for (let i = 0; i < prior.length; i++) {
		if (!sameEvent(prior[i]!, entries[i]!)) throw Error("The run log changed an earlier recorded event.");
	}
	return { entries, view: project(summary, entries) };
}

export async function readRunSnapshot(id: string, options: RequestInit, read: ReadRequest = fetch) {
	const base = runPath(id);
	const response = await read(base, options);
	if (!response.ok) throw Error("The lab could not open this run for your account.");
	const summary = runSchema.parse(await response.json());
	if (summary.id !== id) throw Error("The lab returned another run.");
	// A terminal summary includes all prior deliveries. Read its log afterwards.
	return { summary, ...await readDeliveryView(summary, options, read) };
}
export const artifactSchema = z.object({
	name: label, uri: z.string(), sha256: digest, mime: z.string(), bytes: z.number().int().nonnegative(),
});
export type Artifact = z.infer<typeof artifactSchema>;
const delivery = z.object({
	n: z.number().int().positive(), milestone: label, note: label.optional(), receipt: digest,
	artifacts: z.array(artifactSchema).max(64),
});
export const eventSchema = z.object({
	v: z.literal(1), seq: z.number().int().positive(), time: z.string().datetime({ offset: true }),
	kind: z.string(), data: z.record(z.string(), z.unknown()),
});
export type RunEvent = z.infer<typeof eventSchema>;
export type Version = z.infer<typeof delivery> & { time: string };
export type Activity = { seq: number; time: string; text: string };
export type View = { objective: string; step: string; versions: Version[]; activity: Activity[]; minutes?: number; stopping: boolean };

export function project(run: Run, events: readonly RunEvent[]): View {
	const view: View = { objective: "", step: run.waiting?.text ?? "", versions: [], activity: [], stopping: false };
	const versions = new Map<number, Version>();
	let expected = 1;
	for (const e of events) {
		if (e.seq !== expected++) throw Error("The run log has a gap.");
		const add = (text: string) => view.activity.push({ seq: e.seq, time: e.time, text });
		if (e.kind === "user") {
			const { text = "" } = z.object({ text: z.string().max(256 * 1024).optional() }).parse(e.data);
			if (text.trim()) {
				if (!view.objective) view.objective = text;
				else add(text);
			}
			continue;
		}
		// The candidate lab projects its named campaign events into the session-log extension envelope.
		if (e.kind !== "x-campaign-event") continue;
		switch (e.data.type) {
			case "delivery.published": {
				const version = delivery.parse(e.data);
				if (versions.has(version.n)) throw Error("Two publications claim the same version.");
				versions.set(version.n, { ...version, time: e.time });
				if (view.step === version.milestone) view.step = "";
				break;
			}
			case "milestone.revised": view.step = label.parse(e.data.milestone); break;
			case "feedback.received": add(label.parse(e.data.text)); break;
			case "budget.changed":
				view.minutes = z.number().int().positive().safe().parse(e.data.minutes);
				add(`Budget changed to ${view.minutes} minutes.`); break;
			case "stop.requested": view.stopping = true; add("Stop requested."); break;
		}
	}
	view.versions = [...versions.values()].sort((a, b) => b.n - a.n);
	view.activity.reverse();
	view.objective ||= run.title || "Research run";
	return view;
}

export function runPath(id: string) {
	return "/v1/runs/" + encodeURIComponent(safeId.parse(id));
}

/** Only the same-origin run's explicit budget grant can supply a budget writer. */
export function budgetPath(run: Run): string | undefined {
	const grant = run["x-steering"]?.budget;
	const expected = runPath(run.id) + "/budget";
	return grant?.path === expected ? expected : undefined;
}

function decodeStrictBase64(b64: string): Uint8Array | undefined {
	if (b64.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return undefined;
	if (b64.endsWith("=") && b64.length % 4 !== 0) return undefined;
	const padded = b64.length % 4 === 0 ? b64 : b64 + "=".repeat(4 - (b64.length % 4));
	try {
		const raw = atob(padded);
		const out = new Uint8Array(raw.length);
		for (let k = 0; k < raw.length; k++) out[k] = raw.charCodeAt(k);
		return out;
	} catch {
		return undefined;
	}
}

/** Parse an RFC 9651 dictionary of RFC 9530 byte-sequence digests with strict parameter syntax. */
function parseReprDigestDictionary(header: string): Map<string, Uint8Array> | undefined {
	let i = 0;
	const n = header.length;
	const map = new Map<string, Uint8Array>();
	const skipSp = () => { while (i < n && header[i] === " ") i++; };
	const skipOws = () => { while (i < n && (header[i] === " " || header[i] === "\t")) i++; };
	const readKey = (): string | undefined => {
		const start = i;
		if (i >= n || !/[a-z*]/.test(header[i]!)) return undefined;
		i++;
		while (i < n && /[a-z0-9_.*-]/.test(header[i]!)) i++;
		return header.slice(start, i);
	};
	const readByteSequence = (): Uint8Array | undefined => {
		if (i >= n || header[i] !== ":") return undefined;
		i++;
		const start = i;
		while (i < n && header[i] !== ":") {
			if (!/[A-Za-z0-9+/=]/.test(header[i]!)) return undefined;
			i++;
		}
		if (i >= n || header[i] !== ":") return undefined;
		const decoded = decodeStrictBase64(header.slice(start, i));
		i++;
		return decoded;
	};
	const readDisplayString = (): boolean => {
		if (i + 1 >= n || header[i] !== "%" || header[i + 1] !== "\"") return false;
		i += 2;
		const bytes: number[] = [];
		while (i < n) {
			const ch = header[i++]!;
			if (ch === "\"") {
				try {
					new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
					return true;
				} catch {
					return false;
				}
			}
			if (ch === "%") {
				if (i + 1 >= n) return false;
				const hex = header.slice(i, i + 2);
				if (!/^[0-9a-f]{2}$/.test(hex)) return false;
				bytes.push(Number.parseInt(hex, 16));
				i += 2;
				continue;
			}
			const code = ch.charCodeAt(0);
			if (code < 0x20 || code > 0x7e) return false;
			bytes.push(code);
		}
		return false;
	};
	const readBareItem = (): boolean => {
		if (i >= n) return false;
		const ch = header[i]!;
		if (ch === "\"") {
			i++;
			while (i < n) {
				const c = header[i++]!;
				if (c === "\\") {
					if (i >= n) return false;
					const esc = header[i++]!;
					if (esc !== "\"" && esc !== "\\") return false;
				} else if (c === "\"") {
					return true;
				} else {
					const code = c.charCodeAt(0);
					if (code < 0x20 || code > 0x7e) return false;
				}
			}
			return false;
		}
		if (ch === ":") return readByteSequence() !== undefined;
		if (ch === "?") {
			if (i + 1 >= n || (header[i + 1] !== "0" && header[i + 1] !== "1")) return false;
			i += 2;
			return true;
		}
		if (ch === "@") {
			const m = /^@-?\d{1,15}(?![0-9.])/.exec(header.slice(i));
			if (!m) return false;
			i += m[0].length;
			return true;
		}
		if (ch === "%") return readDisplayString();
		if (ch === "-" || (ch >= "0" && ch <= "9")) {
			const rest = header.slice(i);
			const dec = /^-?\d{1,12}\.\d{1,3}(?![0-9.])/.exec(rest);
			if (dec) { i += dec[0].length; return true; }
			const int = /^-?\d{1,15}(?![0-9.])/.exec(rest);
			if (int) { i += int[0].length; return true; }
			return false;
		}
		if (/[A-Za-z*]/.test(ch)) {
			i++;
			while (i < n && /^[!#$%&'*+\-.^_`|~0-9A-Za-z:/]$/.test(header[i]!)) i++;
			return true;
		}
		return false;
	};
	const readParams = (): boolean => {
		// Per RFC 9651 §4.2.3.2, no whitespace is allowed before ';', only SP after ';'.
		while (i < n && header[i] === ";") {
			i++;
			skipSp();
			if (!readKey()) return false;
			if (i < n && header[i] === "=") {
				i++;
				if (!readBareItem()) return false;
			}
		}
		return true;
	};

	skipSp();
	if (i >= n) return undefined;
	while (true) {
		const key = readKey();
		if (!key || i >= n || header[i] !== "=") return undefined;
		i++;
		const bytes = readByteSequence();
		if (!bytes) return undefined;
		if (!readParams()) return undefined;
		// Per RFC 9651 §4.2.2, duplicate dictionary keys retain their last value.
		map.set(key, bytes);
		skipOws();
		if (i >= n) break;
		if (header[i] !== ",") return undefined;
		i++;
		skipOws();
		if (i >= n) return undefined;
	}
	return map;
}

export function verifyReprDigest(header: string | null, expectedHex: string, contentEncoding?: string | null): void {
	if (header === null) return;
	const parsed = parseReprDigestDictionary(header);
	if (!parsed?.size) throw Error("Artifact Repr-Digest header is malformed.");
	const sha256Bytes = parsed.get("sha-256");
	if (sha256Bytes === undefined) throw Error("Artifact Repr-Digest header lacks a verifiable sha-256 digest.");
	if (sha256Bytes.length !== 32) throw Error("Artifact Repr-Digest header differs from its receipt.");
	const encodings = (contentEncoding ?? "")
		.split(",")
		.map(value => value.trim().toLowerCase())
		.filter(Boolean);
	// Fetch exposes decoded bytes while RFC 9530 Repr-Digest covers the content-coded representation.
	// Identity responses match decoded bytes directly; content-coded responses still verify header syntax here
	// while the receipt's ref.bytes and ref.sha256 cryptographically verify the decoded artifact bytes.
	if (encodings.some(encoding => encoding !== "identity")) return;
	const hex = [...sha256Bytes].map(b => b.toString(16).padStart(2, "0")).join("");
	if (hex !== expectedHex) throw Error("Artifact Repr-Digest header differs from its receipt.");
}

export async function readArtifact(
	ref: Artifact,
	signal: AbortSignal,
	read: ReadRequest = fetch,
	origin: string = location.origin,
): Promise<Blob> {
	const url = new URL(ref.uri, origin);
	if (url.origin !== origin || url.username || url.password || url.hash ||
		!/^\/v1\/artifacts\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(url.pathname))
		throw Error("This reference needs its lab's artifact resolver.");
	const max = 32 * 1024 * 1024;
	if (ref.bytes > max) throw Error("This artifact exceeds the 32 MiB preview limit.");
	const result = await read(url.toString(), { signal, credentials: "same-origin", redirect: "error", cache: "no-store" });
	if (!result.ok || !result.body) throw Error("The lab could not open this artifact.");
	const reader = result.body.getReader();
	const bytes = new Uint8Array(ref.bytes);
	let offset = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value.length > bytes.length - offset) throw Error("Artifact length differs from its receipt.");
			bytes.set(value, offset);
			offset += value.length;
		}
	} finally { await reader.cancel(); }
	if (offset !== bytes.length) throw Error("Artifact length differs from its receipt.");
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	const actualHex = [...hash].map(b => b.toString(16).padStart(2, "0")).join("");
	if (actualHex !== ref.sha256)
		throw Error("Artifact checksum differs from its receipt.");
	verifyReprDigest(result.headers.get("repr-digest"), actualHex, result.headers.get("content-encoding"));
	// Only safe raster images retain their MIME on the Blob; everything else stays non-executable bytes.
	const blobType = SAFE_PREVIEW_MIMES.has(ref.mime) ? ref.mime : "application/octet-stream";
	return new Blob([bytes], { type: blobType });
}
