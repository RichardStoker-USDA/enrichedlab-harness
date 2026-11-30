import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { ENGINE_THEME_KEY, RUN_THEME_KEY, nextThemeClock, readPendingRunTheme, readSavedTheme, reserveThemeClock, saveEngineTheme, saveRunTheme } from "../src/lib/theme.ts";
import { budgetPath, eventSchema, project, readArtifact, readDeliveryView, readRunSnapshot, runPage, runSchema, safeId, verifyReprDigest } from "../src/run/contract.ts";
const run = runSchema.parse({id:"test",session:"test",status:"running",title:"Fixture"});
const event = (seq: number, type: string, more: object={}) => eventSchema.parse({
	v:1,seq,time:"2026-11-18T08:00:00Z",kind:"x-campaign-event",data:{type,...more},
});
const delivered = {milestone:"Manifest",receipt:"a".repeat(64),artifacts:[]};
test("a terminal summary is followed by a fresh log with its last delivery", async () => {
	const requested: string[] = [];
	let finish!: () => void;
	const committed = new Promise<void>(resolve => { finish = resolve; });
	const log: ReturnType<typeof event>[] = [];
	const read = async (path: string) => {
		requested.push(path);
		if (path.endsWith("/log")) return Response.json(log);
		await committed;
		return Response.json({...run, status:"finished", events:1});
	};
	const pending = readRunSnapshot(run.id, {}, read);
	expect(requested).toEqual(["/v1/runs/test"]);
	log.push(event(1, "delivery.published", {...delivered,n:1}));
	finish();
	const snapshot = await pending;
	expect(project(snapshot.summary, snapshot.entries).versions.map(v => v.n)).toEqual([1]);
	expect(requested).toEqual(["/v1/runs/test","/v1/runs/test/log"]);
});
test("terminal summaries reject truncated logs and mutated prior events", async () => {
	const summary = runSchema.parse({...run, status:"finished", events:2});
	await expect(readDeliveryView(summary, {}, async () => Response.json([]))).rejects.toThrow("length does not match");
	const first = event(1, "delivery.published", {...delivered, n:1});
	const rewritten = event(1, "delivery.published", {...delivered, n:1, receipt:"b".repeat(64)});
	const second = event(2, "stop.requested");
	await expect(readDeliveryView(summary, {}, async () => Response.json([rewritten, second]), [first])).rejects.toThrow("changed an earlier");
	const intact = await readDeliveryView(summary, {}, async () => Response.json([first, second]), [first]);
	expect(intact.entries).toHaveLength(2);
});
test("the site and broker run lists keep the returned cursor and accept empty titles", () => {
	const longId = "run:" + "a".repeat(300);
	const longTitle = "t".repeat(2500);
	const untitled = {id:"run:2026+1",session:"s1",status:"running",title:""};
	const oversized = {id:longId,session:"s2",status:"running",title:longTitle,"x-campaign":{nested:true},"x-steering":{messages:true,budget:{unit:"seconds",path:"/v1/runs/x/budget"}}};
	const unroutable = {id:"bad/id",session:"s3",status:"running",title:"Isolated"};
	const unpaired = {id:"bad\ud800id",session:"s4",status:"running",title:"Surrogate"};
	const many = Array.from({length:101}, (_, i) => ({id:`bulk-${i}`,session:`s-${i}`,status:"running" as const}));
	expect(runPage.parse({ data:[run, untitled, oversized, unroutable, unpaired] })).toEqual({
		runs:[run, runSchema.parse(untitled), runSchema.parse(oversized)],
		next:null,
	});
	expect(runPage.parse({ data:many }).runs).toHaveLength(101);
	expect(budgetPath(runSchema.parse(oversized))).toBeUndefined();
	expect(runPage.parse({ runs:[run],next:"after" })).toEqual({ runs:[run],next:"after" });
	expect(runPage.safeParse({ data:[{id:"missing"}] }).success).toBe(false);
	expect(safeId.safeParse("..").success).toBe(false);
	expect(safeId.safeParse("a/b").success).toBe(false);
	expect(safeId.safeParse("bad\ud800id").success).toBe(false);
});
test("image-only user events with empty text do not break replay", () => {
	const imageTurn = eventSchema.parse({v:1,seq:1,time:"2026-11-18T08:00:00Z",kind:"user",data:{text:"",images:[]}});
	const view = project(runSchema.parse({...run, title:""}), [imageTurn]);
	expect(view.objective).toBe("Research run");
	expect(view.activity).toEqual([]);
});
test("artifact reads check Repr-Digest and neutralize active MIME types", async () => {
	const payload = Buffer.from("<svg onload=alert(1)></svg>");
	const sha256 = createHash("sha256").update(payload).digest("hex");
	const b64 = createHash("sha256").update(payload).digest("base64");
	const wrongB64 = createHash("sha256").update("other").digest("base64");
	const ref = {name:"plot.svg", uri:`/v1/artifacts/${sha256}/plot.svg`, sha256, mime:"image/svg+xml", bytes:payload.length};
	const blob = await readArtifact(
		ref,
		new AbortController().signal,
		async () => new Response(payload, {status:200, headers:{"Repr-Digest":`sha-256=:${b64}:;note="a,b"`}}),
		"https://lab.example",
	);
	expect(blob.type).toBe("application/octet-stream");
	const pngPayload = Buffer.from([137, 80, 78, 71]);
	const pngSha = createHash("sha256").update(pngPayload).digest("hex");
	const pngB64 = createHash("sha256").update(pngPayload).digest("base64");
	const pngBlob = await readArtifact(
		{name:"fig.png", uri:`/v1/artifacts/${pngSha}/fig.png`, sha256:pngSha, mime:"image/png", bytes:pngPayload.length},
		new AbortController().signal,
		async () => new Response(pngPayload, {status:200, headers:{"Repr-Digest":`sha-256=:${pngB64}:`}}),
		"https://lab.example",
	);
	expect(pngBlob.type).toBe("image/png");
	await expect(readArtifact(
		ref,
		new AbortController().signal,
		async () => new Response(payload, {status:200, headers:{"Repr-Digest":`sha-256=:${wrongB64}:`}}),
		"https://lab.example",
	)).rejects.toThrow("Repr-Digest");
	const sha512 = createHash("sha512").update("other").digest("base64");
	await expect(readArtifact(
		ref,
		new AbortController().signal,
		async () => new Response(payload, {status:200, headers:{"Repr-Digest":`sha-512=:${sha512}:`}}),
		"https://lab.example",
	)).rejects.toThrow("sha-256");
	const unpaddedB64 = b64.replace(/=+$/, "");
	expect(() => verifyReprDigest(`sha-256=:${unpaddedB64}:`, sha256)).not.toThrow();
	expect(() => verifyReprDigest(`sha-256=:${wrongB64}:, sha-256=:${b64}:;created=@1;note=%"ok";label="a,b"`, sha256)).not.toThrow();
	expect(() => verifyReprDigest(`sha-256=:${b64}:;note=`, sha256)).toThrow("malformed");
	expect(() => verifyReprDigest(`sha-256=:${b64}: ;note="sp"`, sha256)).toThrow("malformed");
	expect(() => verifyReprDigest(`sha-256=:${b64}:;num=1234567890123.1`, sha256)).toThrow("malformed");
	expect(() => verifyReprDigest(`sha-256=:A:, sha-256=:${b64}:`, sha256)).toThrow("malformed");
	expect(() => verifyReprDigest("not-a-digest", sha256)).toThrow("malformed");
	// Valid RFC 9530 Repr-Digest on a gzip-coded response passes when receipt bytes/sha256 match,
	// while malformed header syntax on a gzip-coded response is still rejected.
	const gzipBlob = await readArtifact(
		ref,
		new AbortController().signal,
		async () => new Response(payload, { status: 200, headers: { "Content-Encoding": "gzip", "Repr-Digest": `sha-256=:${wrongB64}:` } }),
		"https://lab.example",
	);
	expect(gzipBlob.type).toBe("application/octet-stream");
	await expect(readArtifact(
		ref,
		new AbortController().signal,
		async () => new Response(payload, { status: 200, headers: { "Content-Encoding": "gzip", "Repr-Digest": "sha-256=:A:" } }),
		"https://lab.example",
	)).rejects.toThrow("malformed");
});
test("an invalid final delivery never produces a terminal view", async () => {
	const corrupt = [event(1,"delivery.published",{...delivered,n:1}),event(2,"delivery.published",{...delivered,n:1})];
	const summary = runSchema.parse({...run,status:"finished"});
	await expect(readDeliveryView(summary, {}, async () => Response.json(corrupt))).rejects.toThrow("Two publications");
	const fixed = await readDeliveryView(summary, {}, async () => Response.json(corrupt.slice(0,1)));
	expect(fixed.view.versions.map(v => v.n)).toEqual([1]);
});
test("ordered versions and person steering are reconstructed from the log", () => {
	const actual=project(run,[event(1,"delivery.published",{...delivered,n:1}),event(2,"delivery.published",{...delivered,n:2}),
		event(3,"feedback.received",{text:"Check the manifest"}),event(4,"budget.changed",{minutes:30}),event(5,"stop.requested")]);
	expect(actual.versions.map(v=>v.n)).toEqual([2,1]);
	expect(actual.activity.at(-1)?.text).toBe("Check the manifest");
	expect(actual.minutes).toBe(30); expect(actual.stopping).toBe(true);
});
test("gaps and conflicting version numbers refuse the projection",()=>{
	expect(()=>project(run,[event(2,"stop.requested")])).toThrow();
	expect(()=>project(run,[event(1,"delivery.published",{...delivered,n:1}),event(2,"delivery.published",{...delivered,n:1})])).toThrow();
});
test("budget changes are bound to the selected run's advertised writer",()=>{
	expect(budgetPath(run)).toBeUndefined();
	for (const path of ["https://outside.example/a","/v1/runs/other/budget","/admin"]) {
		expect(budgetPath({...run,"x-steering":{budget:{unit:"minutes",path}}})).toBeUndefined();
	}
	expect(budgetPath({...run,"x-steering":{budget:{unit:"minutes",path:"/v1/runs/test/budget"}}})).toBe("/v1/runs/test/budget");
});
test("theme sync handles same-ms ties, quota fallbacks, mirrors, and denied storage", async () => {
	const store = new Map<string, string>();
	let failEngineSet = false;
	let denyStorage = false;
	const orig = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: {
			getItem: (k: string) => {
				if (denyStorage) throw new Error("SecurityError");
				return store.get(k) ?? null;
			},
			setItem: (k: string, v: string) => {
				if (denyStorage) throw new Error("SecurityError");
				if (failEngineSet && k === ENGINE_THEME_KEY) throw new Error("QuotaExceededError");
				store.set(k, v);
			},
			removeItem: (k: string) => {
				if (denyStorage) throw new Error("SecurityError");
				store.delete(k);
			},
		},
	});
	try {
		// Same-millisecond tie: workbench starts light at ts T, run writes dark at same T.
		const run = await saveRunTheme("dark");
		await saveEngineTheme("light", run.ts);
		expect(readSavedTheme()).toBe("dark");
		expect(readPendingRunTheme()?.id).toBe(run.id);
		// Replaying acks that exact run record; a newer run record written during replay stays pending.
		const newer = await saveRunTheme("auto");
		expect(await saveEngineTheme("dark", run.ts, { ack: run.id })).toBe(true);
		expect(readSavedTheme()).toBe("auto");
		expect(readPendingRunTheme()?.id).toBe(newer.id);

		// Quota failure on workbench save removes only the exact observed run ID, preserving newer in-flight runs.
		store.clear();
		const oldRun = await saveRunTheme("dark");
		const wbTs = reserveThemeClock();
		expect(wbTs).toBeGreaterThan(oldRun.ts);
		failEngineSet = true;
		await saveEngineTheme("light", wbTs, { targetRunId: oldRun.id });
		failEngineSet = false;
		expect(store.has(RUN_THEME_KEY)).toBe(false);
		expect(readPendingRunTheme()).toBeUndefined();
		expect(readSavedTheme()).toBe("light");

		store.clear();
		const wbStart = reserveThemeClock();
		await saveRunTheme("dark");
		failEngineSet = true;
		await saveEngineTheme("light", wbStart, { targetRunId: undefined });
		failEngineSet = false;
		expect(store.has(RUN_THEME_KEY)).toBe(true);
		expect(readPendingRunTheme()?.theme).toBe("dark");

		// Clean-install persistent quota writes compact timestamped fallback and carries its floor through
		// mirror fallback and promotion to a full engine mirror once quota clears.
		store.clear();
		failEngineSet = true;
		const t1 = nextThemeClock();
		expect(await saveEngineTheme("light", t1)).toBe(true);
		expect(readSavedTheme()).toBe("light");
		expect(await saveEngineTheme("dark", t1 - 1)).toBe(false);
		expect(readSavedTheme()).toBe("light");
		expect(await saveEngineTheme("light", t1 + 1, { expectedEngine: null, mirror: true })).toBe(true);
		failEngineSet = false;
		expect(await saveEngineTheme("light", t1 + 2, { expectedEngine: null, mirror: true })).toBe(true);
		expect(await saveEngineTheme("dark", t1 - 1)).toBe(false);
		expect(readSavedTheme()).toBe("light");

		// Pre-ID baseline record rejection floor stays separate from explicit-save timestamps so a newer
		// explicit save (20001) still beats an earlier save (20000) while keeping dark@20200 suppressed.
		store.clear();
		store.set(RUN_THEME_KEY, JSON.stringify({ theme: "dark", ts: 20200, base: "auto" }));
		failEngineSet = true;
		expect(await saveEngineTheme("light", 20000, { expectedEngine: null, mirror: true })).toBe(true);
		failEngineSet = false;
		expect(await saveEngineTheme("light", 20000)).toBe(true);
		expect(await saveEngineTheme("auto", 20001)).toBe(true);
		expect(readSavedTheme()).toBe("auto");
		expect(readPendingRunTheme("auto")).toBeUndefined();

		// Compact fallback ack & mirror round-trip preserves acknowledgment tie protection (acked -> floorAcked).
		store.clear();
		const compactRun = await saveRunTheme("dark");
		failEngineSet = true;
		expect(await saveEngineTheme("dark", compactRun.ts, { ack: compactRun.id })).toBe(true);
		expect(await saveEngineTheme("light", compactRun.ts + 1, { mirror: true })).toBe(true);
		failEngineSet = false;
		expect(await saveEngineTheme("light", compactRun.ts + 2, { mirror: true })).toBe(true);
		expect(await saveEngineTheme("auto", compactRun.ts)).toBe(false);
		expect(readSavedTheme()).toBe("light");
		expect(readPendingRunTheme("auto")).toBeUndefined();

		// Persistent quota retires a superseded ENGINE_THEME_KEY so fresh tabs do not read the stale cache.
		store.clear();
		store.set(ENGINE_THEME_KEY, JSON.stringify({ theme: "dark", ts: 1000 }));
		failEngineSet = true;
		await saveEngineTheme("light", 2000);
		failEngineSet = false;
		expect(readSavedTheme()).toBe("light");

		// Legacy enrichedlab.run.theme (from 308c622) is read as fallback and retired once engine saves.
		store.clear();
		store.set("enrichedlab.run.theme", "dark");
		expect(readSavedTheme()).toBe("dark");
		expect(await saveEngineTheme("light", nextThemeClock())).toBe(true);
		expect(store.has("enrichedlab.run.theme")).toBe(false);
		expect(readSavedTheme()).toBe("light");

		// Overlapping explicit save supersedes a ui.get read mirror, but cannot undercut an intervening confirmed ack.
		store.clear();
		expect(await saveEngineTheme("auto", 1100, { expectedEngine: null, mirror: true })).toBe(true);
		expect(await saveEngineTheme("dark", 1000)).toBe(true);
		expect(readSavedTheme()).toBe("dark");

		store.clear();
		const ackedRun = await saveRunTheme("dark");
		expect(await saveEngineTheme("dark", ackedRun.ts, { ack: ackedRun.id })).toBe(true);
		expect(await saveEngineTheme("auto", ackedRun.ts + 100, { mirror: true })).toBe(true);
		expect(await saveEngineTheme("light", ackedRun.ts - 100)).toBe(false);
		expect(readSavedTheme()).toBe("auto");
		expect(readPendingRunTheme()).toBeUndefined();

		// Storage denial never throws from saveEngineTheme or saveRunTheme.
		denyStorage = true;
		expect(await saveEngineTheme("dark", nextThemeClock())).toBe(false);
		expect((await saveRunTheme("light")).theme).toBe("light");
		denyStorage = false;
	} finally {
		if (orig) Object.defineProperty(globalThis, "localStorage", orig);
		else delete (globalThis as Record<string, unknown>).localStorage;
	}
});
