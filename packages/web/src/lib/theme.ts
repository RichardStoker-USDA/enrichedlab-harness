// Color tokens are written with light-dark(), so reading a custom property returns that expression, not a color.
// Canvas drawing, the terminal and apps in frames need the color itself, resolved for the current mode.

export type ThemeChoice = "auto" | "light" | "dark";
export const ENGINE_THEME_KEY = "enrichedlab.theme.engine";
export const RUN_THEME_KEY = "enrichedlab.theme.run";
const FALLBACK_THEME_KEY = "enrichedlab.theme";
const LEGACY_RUN_THEME_KEY = "enrichedlab.run.theme";
const THEME_LOCK_NAME = "enrichedlab.theme.storage";

export interface EngineThemeRecord {
	theme: ThemeChoice;
	ts: number;
	ack?: string;
	mirror?: true;
	/** Highest confirmed non-mirror timestamp preceding this read mirror. */
	floor?: number;
	/** Acknowledged run ID at `floor`, if any, preserved across read mirrors. */
	floorAck?: string;
	/** Timestamp floor needed to keep a rejected pre-ID baseline record superseded when replacing this mirror. */
	rejectedLegacyFloor?: number;
}

export interface RunThemeRecord {
	theme: ThemeChoice;
	ts: number;
	id: string;
	/** Only set on pre-ID records that recorded an engine baseline. */
	legacyBase?: ThemeChoice;
}

export interface FallbackThemeRecord {
	theme: ThemeChoice;
	ts: number;
	acked?: true;
	mirror?: true;
	floor?: number;
	floorAcked?: true;
	rejectedLegacyFloor?: number;
}

export interface SaveEngineOptions {
	/** Explicit run record ID acknowledged by a replay write. */
	ack?: string;
	/** Exact run record ID observed when a workbench save began; only this ID may be cleared on quota failure. */
	targetRunId?: string;
	/** For mirror writes from ui.get, abort if ENGINE_THEME_KEY changed since this snapshot was taken. */
	expectedEngine?: EngineThemeRecord | null;
	/** For mirror writes from ui.get, abort if FALLBACK_THEME_KEY changed since this snapshot was taken. */
	expectedFallback?: FallbackThemeRecord | null;
	/** True when mirroring a ui.get read rather than persisting an explicit ui.set write. */
	mirror?: boolean;
}

let committedClock = 0;
let runIdCounter = 0;

function isThemeChoice(value: unknown): value is ThemeChoice {
	return value === "auto" || value === "light" || value === "dark";
}

export function normalizeTheme(value: string | null | undefined): ThemeChoice {
	if (value === "light" || value === "dark") return value;
	return "auto";
}

function nextRunId(ts: number): string {
	const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Math.random().toString(36).slice(2);
	return `${ts}-${++runIdCounter}-${rand}`;
}

function withThemeLock<T>(fn: () => T): Promise<T> {
	const locks = (globalThis as { navigator?: { locks?: { request?: <R>(name: string, cb: () => R | Promise<R>) => Promise<R> } } }).navigator?.locks;
	if (locks && typeof locks.request === "function") {
		try {
			return locks.request(THEME_LOCK_NAME, () => fn()).catch(() => fn());
		} catch {
			return Promise.resolve(fn());
		}
	}
	return Promise.resolve(fn());
}

function parseEngineRecord(raw: string | null): EngineThemeRecord | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as Partial<EngineThemeRecord>;
		if (parsed && typeof parsed === "object" && isThemeChoice(parsed.theme) && typeof parsed.ts === "number" && Number.isFinite(parsed.ts)) {
			const ack = typeof parsed.ack === "string" && parsed.ack.length > 0 ? parsed.ack : undefined;
			const mirror = parsed.mirror === true ? true : undefined;
			const floor = typeof parsed.floor === "number" && Number.isFinite(parsed.floor) && parsed.floor > 0 ? parsed.floor : undefined;
			const floorAck = typeof parsed.floorAck === "string" && parsed.floorAck.length > 0 ? parsed.floorAck : undefined;
			const rejectedLegacyFloor =
				typeof parsed.rejectedLegacyFloor === "number" && Number.isFinite(parsed.rejectedLegacyFloor) && parsed.rejectedLegacyFloor > 0
					? parsed.rejectedLegacyFloor
					: undefined;
			return {
				theme: parsed.theme,
				ts: parsed.ts,
				...(ack ? { ack } : {}),
				...(mirror ? { mirror } : {}),
				...(floor ? { floor } : {}),
				...(floorAck ? { floorAck } : {}),
				...(rejectedLegacyFloor ? { rejectedLegacyFloor } : {}),
			};
		}
	} catch {
		// Ignore malformed storage values.
	}
	return undefined;
}

function parseRunRecord(raw: string | null): RunThemeRecord | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as Partial<RunThemeRecord> & { base?: unknown };
		if (parsed && typeof parsed === "object" && isThemeChoice(parsed.theme) && typeof parsed.ts === "number" && Number.isFinite(parsed.ts)) {
			const hasId = typeof parsed.id === "string" && parsed.id.length > 0;
			const id = hasId ? parsed.id! : `legacy-run:${parsed.ts}:${parsed.theme}`;
			const legacyBase = !hasId && isThemeChoice(parsed.base) ? parsed.base : undefined;
			return { theme: parsed.theme, ts: parsed.ts, id, ...(legacyBase ? { legacyBase } : {}) };
		}
	} catch {
		// Ignore malformed storage values.
	}
	return undefined;
}

function parseFallbackRecord(raw: string | null): FallbackThemeRecord | undefined {
	if (!raw) return undefined;
	if (isThemeChoice(raw)) return { theme: raw, ts: 0 };
	const match = /^(auto|light|dark)@(\d+)(?:(a)|(m(\d*)(a)?))?(?:r(\d+))?$/.exec(raw);
	if (match) {
		const ts = Number(match[2]);
		if (Number.isFinite(ts)) {
			const acked = match[3] === "a" ? true : undefined;
			const mirror = match[4] !== undefined ? true : undefined;
			const floor = match[5] ? Number(match[5]) : undefined;
			const floorAcked = match[6] === "a" ? true : undefined;
			const rejectedLegacyFloor = match[7] ? Number(match[7]) : undefined;
			return {
				theme: match[1] as ThemeChoice,
				ts,
				...(acked ? { acked } : {}),
				...(mirror ? { mirror } : {}),
				...(floor !== undefined && Number.isFinite(floor) && floor > 0 ? { floor } : {}),
				...(floorAcked ? { floorAcked } : {}),
				...(rejectedLegacyFloor !== undefined && Number.isFinite(rejectedLegacyFloor) && rejectedLegacyFloor > 0 ? { rejectedLegacyFloor } : {}),
			};
		}
	}
	return undefined;
}

export function readFallbackRecord(): FallbackThemeRecord | undefined {
	try {
		return parseFallbackRecord(localStorage.getItem(FALLBACK_THEME_KEY));
	} catch {
		return undefined;
	}
}

function readLegacyRunTheme(): ThemeChoice | undefined {
	try {
		const oldRun = localStorage.getItem(LEGACY_RUN_THEME_KEY);
		if (oldRun !== null) return normalizeTheme(oldRun);
	} catch {
		// Browser storage may be disabled.
	}
	return undefined;
}

export function sameEngineRecord(a: EngineThemeRecord | undefined, b: EngineThemeRecord | undefined): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return (
		a.theme === b.theme &&
		a.ts === b.ts &&
		a.ack === b.ack &&
		a.mirror === b.mirror &&
		a.floor === b.floor &&
		a.floorAck === b.floorAck &&
		a.rejectedLegacyFloor === b.rejectedLegacyFloor
	);
}

export function sameFallbackRecord(a: FallbackThemeRecord | undefined, b: FallbackThemeRecord | undefined): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return (
		a.theme === b.theme &&
		a.ts === b.ts &&
		a.acked === b.acked &&
		a.mirror === b.mirror &&
		a.floor === b.floor &&
		a.floorAcked === b.floorAcked &&
		a.rejectedLegacyFloor === b.rejectedLegacyFloor
	);
}

export function readEngineRecord(): EngineThemeRecord | undefined {
	try {
		return parseEngineRecord(localStorage.getItem(ENGINE_THEME_KEY));
	} catch {
		// Browser storage may be disabled.
	}
	return undefined;
}

function readRunRecord(): RunThemeRecord | undefined {
	try {
		return parseRunRecord(localStorage.getItem(RUN_THEME_KEY));
	} catch {
		// Browser storage may be disabled.
	}
	return undefined;
}

function isRunRecordAcknowledged(run: RunThemeRecord, eng: EngineThemeRecord | undefined, engineTheme?: ThemeChoice): boolean {
	const fallback = eng ? undefined : readFallbackRecord();
	if (eng) {
		if (eng.ack !== undefined && eng.ack === run.id) return true;
		if (run.ts < eng.ts) return true;
		if (run.ts === eng.ts && eng.theme === run.theme) return true;
		if (run.legacyBase !== undefined && eng.rejectedLegacyFloor !== undefined && run.ts < eng.rejectedLegacyFloor) return true;
	} else if (fallback) {
		if (fallback.ts > 0 && run.ts < fallback.ts) return true;
		if (run.legacyBase !== undefined && fallback.rejectedLegacyFloor !== undefined && run.ts < fallback.rejectedLegacyFloor) return true;
	}
	if (run.legacyBase !== undefined && engineTheme !== undefined && eng?.theme !== engineTheme && run.legacyBase !== engineTheme) {
		return true;
	}
	return false;
}

/**
 * Compute a timestamp strictly above observed storage records and `floor` without mutating the committed clock,
 * so a rejected or quota-failed save cannot leave the local clock artificially ahead of wall time.
 */
export function reserveThemeClock(floor = 0): number {
	const eng = readEngineRecord()?.ts ?? 0;
	const run = readRunRecord()?.ts ?? 0;
	const fallback = readFallbackRecord()?.ts ?? 0;
	return Math.max(Date.now(), committedClock + 1, eng + 1, run + 1, fallback + 1, floor + 1);
}

export function commitThemeClock(ts: number): void {
	if (ts > committedClock) committedClock = ts;
}

/** Advance and commit the monotonic logical clock (for synchronous helpers and tests). */
export function nextThemeClock(floor = 0): number {
	const ts = reserveThemeClock(floor);
	commitThemeClock(ts);
	return ts;
}

export function readSavedTheme(): ThemeChoice {
	const eng = readEngineRecord();
	const run = readRunRecord();
	if (run && !isRunRecordAcknowledged(run, eng)) return run.theme;
	if (eng) return eng.theme;
	return readFallbackRecord()?.theme ?? readLegacyRunTheme() ?? "auto";
}

/** Return the standalone run tab's theme if it has not yet been acknowledged or superseded by the engine. */
export function readPendingRunTheme(engineTheme?: ThemeChoice): RunThemeRecord | undefined {
	const run = readRunRecord();
	if (!run) return undefined;
	const eng = readEngineRecord();
	return isRunRecordAcknowledged(run, eng, engineTheme) ? undefined : run;
}

/**
 * If a pre-ID baseline run record was rejected because the engine diverged externally, return its timestamp
 * so a read mirror can durably supersede it even if it arrived while `ui.get` was in flight.
 */
export function readRejectedLegacyRunTs(engineTheme: ThemeChoice): number {
	const run = readRunRecord();
	if (!run || run.legacyBase === undefined) return 0;
	const eng = readEngineRecord();
	if (eng?.theme !== engineTheme && run.legacyBase !== engineTheme) return run.ts;
	return 0;
}

export function applyDocumentTheme(theme: ThemeChoice): void {
	const root = document.documentElement;
	if (theme === "auto") root.removeAttribute("data-theme");
	else root.setAttribute("data-theme", theme);
}

/** Write exclusively to the standalone run-view key under the cross-tab storage lock. */
export function saveRunTheme(theme: ThemeChoice): Promise<RunThemeRecord> {
	return withThemeLock(() => {
		const ts = reserveThemeClock();
		const record: RunThemeRecord = { theme, ts, id: nextRunId(ts) };
		try {
			localStorage.setItem(RUN_THEME_KEY, JSON.stringify(record));
			commitThemeClock(ts);
		} catch {
			// Browser storage may be disabled or full; leave committedClock unchanged.
		}
		return record;
	});
}

function canWriteEngine(existing: EngineThemeRecord | undefined, ts: number, ack: string | undefined, isMirror: boolean): boolean {
	if (!existing) return true;
	// An overlapping explicit save supersedes a read mirror only if it is not older than any confirmed
	// non-mirror write or acknowledgment that preceded the mirror.
	if (existing.mirror === true && !isMirror) {
		const confirmedFloor = existing.floor ?? 0;
		if (ts < confirmedFloor) return false;
		if (ts === confirmedFloor && existing.floorAck !== undefined && ack === undefined) return false;
		return true;
	}
	if (ts < existing.ts) return false;
	if (ts === existing.ts && existing.ack !== undefined && ack === undefined) return false;
	return true;
}

function canWriteFallback(prev: FallbackThemeRecord | undefined, ts: number, ack: string | undefined, isMirror: boolean): boolean {
	if (!prev || prev.ts === 0) return true;
	if (prev.mirror === true && !isMirror) {
		const confirmedFloor = prev.floor ?? 0;
		if (ts < confirmedFloor) return false;
		if (ts === confirmedFloor && prev.floorAcked && ack === undefined) return false;
		return true;
	}
	if (ts < prev.ts) return false;
	if (ts === prev.ts && prev.acked && ack === undefined) return false;
	return ts > prev.ts || ack !== undefined;
}

function buildFallbackPayload(
	theme: ThemeChoice,
	ts: number,
	ack: string | undefined,
	mirror: boolean,
	existing: EngineThemeRecord | undefined,
	prevFallback: FallbackThemeRecord | undefined,
	rejectedLegacyFloor: number,
): string {
	const nextRejected = Math.max(
		rejectedLegacyFloor,
		existing?.rejectedLegacyFloor ?? 0,
		prevFallback?.rejectedLegacyFloor ?? 0,
	);
	const rejectedSuffix = nextRejected > 0 ? `r${nextRejected}` : "";
	if (!mirror) return `${theme}@${ts}${ack !== undefined ? "a" : ""}${rejectedSuffix}`;
	const existingFloor = existing ? (existing.mirror ? (existing.floor ?? 0) : existing.ts) : 0;
	const fallbackFloor = prevFallback ? (prevFallback.mirror ? (prevFallback.floor ?? 0) : prevFallback.ts) : 0;
	const floor = Math.max(existingFloor, fallbackFloor);
	const existingFloorAcked = existing ? (existing.mirror ? existing.floorAck !== undefined : existing.ack !== undefined) : false;
	const fallbackFloorAcked = prevFallback ? (prevFallback.mirror ? Boolean(prevFallback.floorAcked) : Boolean(prevFallback.acked)) : false;
	const floorAcked = floor > 0 && ((floor === existingFloor && existingFloorAcked) || (floor === fallbackFloor && fallbackFloorAcked));
	return `${theme}@${ts}m${floor > 0 ? floor : ""}${floorAcked ? "a" : ""}${rejectedSuffix}`;
}

function buildEnginePayload(
	theme: ThemeChoice,
	ts: number,
	ack: string | undefined,
	mirror: boolean,
	existing: EngineThemeRecord | undefined,
	prevFallback: FallbackThemeRecord | undefined,
	rejectedLegacyFloor: number,
): string {
	const nextRejectedFloor = Math.max(
		rejectedLegacyFloor,
		existing?.rejectedLegacyFloor ?? 0,
		prevFallback?.rejectedLegacyFloor ?? 0,
	);
	if (!mirror) {
		return JSON.stringify({
			theme,
			ts,
			...(ack ? { ack } : {}),
			...(nextRejectedFloor > 0 ? { rejectedLegacyFloor: nextRejectedFloor } : {}),
		});
	}
	const existingFloor = existing ? (existing.mirror ? (existing.floor ?? 0) : existing.ts) : 0;
	const fallbackFloor = prevFallback ? (prevFallback.mirror ? (prevFallback.floor ?? 0) : prevFallback.ts) : 0;
	const floor = Math.max(existingFloor, fallbackFloor);
	const existingFloorAck = existing ? (existing.mirror ? existing.floorAck : existing.ack) : undefined;
	const fallbackFloorAck = prevFallback && (prevFallback.mirror ? prevFallback.floorAcked : prevFallback.acked) ? "1" : undefined;
	const floorAck =
		floor > 0
			? floor === existingFloor && existingFloorAck
				? existingFloorAck
				: floor === fallbackFloor
					? fallbackFloorAck
					: undefined
			: undefined;
	return JSON.stringify({
		theme,
		ts,
		mirror: true,
		...(floor > 0 ? { floor } : {}),
		...(floor > 0 && floorAck ? { floorAck } : {}),
		...(nextRejectedFloor > 0 ? { rejectedLegacyFloor: nextRejectedFloor } : {}),
	});
}

/** Write exclusively to the engine-owned key under the cross-tab storage lock. */
export function saveEngineTheme(theme: ThemeChoice, ts: number, options: SaveEngineOptions = {}): Promise<boolean> {
	const { ack, targetRunId, expectedEngine, expectedFallback, mirror = false } = options;
	const cleanupRunId = ack ?? targetRunId;
	return withThemeLock(() => {
		try {
			const existing = readEngineRecord();
			if (expectedEngine !== undefined && !sameEngineRecord(existing, expectedEngine ?? undefined)) {
				return false;
			}
			const prevFallback = readFallbackRecord();
			if (expectedFallback !== undefined && !sameFallbackRecord(prevFallback, expectedFallback ?? undefined)) {
				return false;
			}
			if (!existing && prevFallback && !canWriteFallback(prevFallback, ts, ack, mirror)) return false;
			const rejectedLegacyTs = mirror ? readRejectedLegacyRunTs(theme) : 0;
			const rejectedLegacyFloor = rejectedLegacyTs > 0 ? rejectedLegacyTs + 1 : 0;
			const effectiveTs = mirror ? Math.max(ts, rejectedLegacyFloor) : ts;
			if (!canWriteEngine(existing, effectiveTs, ack, mirror)) return false;
			const payload = buildEnginePayload(theme, effectiveTs, ack, mirror, existing, prevFallback, rejectedLegacyFloor);
			try {
				localStorage.setItem(ENGINE_THEME_KEY, payload);
				commitThemeClock(effectiveTs);
				try {
					if (prevFallback) localStorage.removeItem?.(FALLBACK_THEME_KEY);
					localStorage.removeItem?.(LEGACY_RUN_THEME_KEY);
				} catch {
					// Best-effort cleanup of fallback keys.
				}
				return true;
			} catch {
				// Quota fallback: retire legacy run key, retry ENGINE_THEME_KEY, clear exact-ID run record if
				// needed, retire any superseded ENGINE_THEME_KEY cache, and fall back to a compact timestamped token.
				try {
					localStorage.removeItem?.(LEGACY_RUN_THEME_KEY);
					const afterLegacy = readEngineRecord();
					if ((expectedEngine === undefined || sameEngineRecord(afterLegacy, expectedEngine ?? undefined)) && canWriteEngine(afterLegacy, effectiveTs, ack, mirror)) {
						try {
							localStorage.setItem(ENGINE_THEME_KEY, buildEnginePayload(theme, effectiveTs, ack, mirror, afterLegacy, prevFallback, rejectedLegacyFloor));
							commitThemeClock(effectiveTs);
							return true;
						} catch {
							// Storage still full; fall through to exact-ID run cleanup.
						}
					}
					if (cleanupRunId !== undefined) {
						const currentRun = readRunRecord();
						if (currentRun && currentRun.id === cleanupRunId) {
							localStorage.removeItem?.(RUN_THEME_KEY);
						}
					}
					const afterRun = readEngineRecord();
					if ((expectedEngine === undefined || sameEngineRecord(afterRun, expectedEngine ?? undefined)) && canWriteEngine(afterRun, effectiveTs, ack, mirror)) {
						const retryPayload = buildEnginePayload(theme, effectiveTs, ack, mirror, afterRun, prevFallback, rejectedLegacyFloor);
						try {
							localStorage.setItem(ENGINE_THEME_KEY, retryPayload);
							commitThemeClock(effectiveTs);
							return true;
						} catch {
							if (afterRun) {
								try {
									localStorage.removeItem?.(ENGINE_THEME_KEY);
									localStorage.setItem(ENGINE_THEME_KEY, retryPayload);
									commitThemeClock(effectiveTs);
									return true;
								} catch {
									// ENGINE_THEME_KEY remains blocked; proceed to compact fallback token.
								}
							}
							const latestFallback = readFallbackRecord();
							if (canWriteFallback(latestFallback, effectiveTs, ack, mirror)) {
								try {
									localStorage.setItem(FALLBACK_THEME_KEY, buildFallbackPayload(theme, effectiveTs, ack, mirror, afterRun, latestFallback, rejectedLegacyFloor));
									commitThemeClock(effectiveTs);
									return true;
								} catch {
									// Storage refuses all writes; stale cache is already retired.
								}
							}
						}
					}
				} catch {
					// Best-effort cleanup when storage is unavailable.
				}
				return false;
			}
		} catch {
			return false;
		}
	});
}

/** A color token (`--text`, `--canvas`) as the browser resolves it here and now, in rgb() form. */
export function tokenColor(name: string, scope: Element = document.documentElement): string {
	const probe = document.createElement("span");
	probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;color:var(${name})`;
	scope.appendChild(probe);
	const value = getComputedStyle(probe).color;
	probe.remove();
	return value;
}

/** Calls `change` whenever light or dark mode changes, from the app's setting or the system's. Returns the stop. */
export function onThemeChange(change: () => void): () => void {
	const media = matchMedia("(prefers-color-scheme: dark)");
	const observer = new MutationObserver(change);
	observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
	media.addEventListener("change", change);
	return () => {
		observer.disconnect();
		media.removeEventListener("change", change);
	};
}
