import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import type { UiPrefs } from "@enrichedlab/protocol";
import { readPendingRunTheme, saveRunTheme } from "../src/lib/theme.ts";

type Deferred<T> = {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: Error) => void;
};

function defer<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

test("workbench preference reloads, rollbacks, cleared optionals, and engine notifications stay consistent", async () => {
	const { compileModule } = await import("../node_modules/svelte/src/compiler/index.js");
	const transpiler = new Bun.Transpiler({ loader: "ts" });
	Bun.plugin({
		name: "svelte-ts-store-test",
		setup(build) {
			build.onLoad({ filter: /\.svelte\.ts$/ }, ({ path: filePath }) => ({
				contents: compileModule(transpiler.transformSync(readFileSync(filePath, "utf8")), {
					filename: filePath,
					generate: "client",
				}).js.code,
				loader: "js",
			}));
		},
	});

	const origStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	const origSessionStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
	const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	const storageMap = new Map<string, string>();
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => storageMap.get(key) ?? null,
			setItem: (key: string, value: string) => {
				storageMap.set(key, value);
			},
			removeItem: (key: string) => {
				storageMap.delete(key);
			},
			clear: () => storageMap.clear(),
		},
	});
	Object.defineProperty(globalThis, "sessionStorage", {
		configurable: true,
		value: {
			getItem: () => null,
			setItem: () => {},
			removeItem: () => {},
		},
	});
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			location: { hash: "", origin: "http://127.0.0.1:4321" },
			addEventListener: () => {},
			matchMedia: () => ({ matches: false }),
			open: () => {},
		},
	});

	const { rpc } = await import("../src/lib/rpc.ts");
	const { lab } = await import("../src/lib/store.svelte.ts");
	const origCall = rpc.call;
	const origOn = rpc.on;
	const origConnect = rpc.connect;
	const listeners = new Map<string, ((data: unknown) => void)[]>();

	try {
		(rpc as unknown as { connect: () => void }).connect = () => {};
		(rpc as unknown as { on: (method: string, fn: (data: unknown) => void) => () => void }).on = (method, fn) => {
			const list = listeners.get(method) ?? [];
			list.push(fn);
			listeners.set(method, list);
			return () => {};
		};
		const emit = (method: string, data: unknown) => {
			for (const fn of listeners.get(method) ?? []) fn(data);
		};
		const mockRpc = (handler: (method: string, params: Record<string, unknown>) => Promise<unknown>) => {
			(rpc as unknown as { call: (method: string, params: Record<string, unknown>) => Promise<unknown> }).call = (
				method,
				params,
			) => {
				if (method === "ui.get" || method === "ui.set") return handler(method, params);
				if (method === "session.list" || method === "site.list") return Promise.resolve([]);
				if (method === "model.list") return Promise.resolve({ models: [], default: undefined });
				if (method === "app.list") return Promise.resolve({ apps: [], lab: [] });
				return Promise.resolve({});
			};
		};
		const storeLab = lab as unknown as {
			ui: UiPrefs;
			listen: () => void;
			reload: () => Promise<void>;
			setUi: (prefs: Partial<UiPrefs>) => Promise<void>;
		};
		storeLab.listen();

		// 0. Before any engine baseline arrives, rejecting a theme edit must not discard initial ui.get or ack against defaults.
		storageMap.clear();
		{
			await saveRunTheme("auto");
			const uiGet = defer<UiPrefs>();
			const userSet = defer<UiPrefs>();
			const replaySet = defer<UiPrefs>();
			const replayStarted = defer<void>();
			const calls: Partial<UiPrefs>[] = [];
			mockRpc((method, params) => {
				if (method === "ui.get") return uiGet.promise;
				calls.push(params as Partial<UiPrefs>);
				if (calls.length === 1) return userSet.promise;
				replayStarted.resolve();
				return replaySet.promise;
			});
			const reloadP = storeLab.reload();
			const userP = storeLab.setUi({ theme: "light" });
			userSet.reject(new Error("denied"));
			await userP;
			// Pending "auto" choice must still be unacknowledged until the engine baseline arrives.
			expect(readPendingRunTheme("dark")?.theme).toBe("auto");
			uiGet.resolve({
				theme: "dark",
				showReasoning: false,
				permissions: "ask",
				reasoningSummaries: false,
			});
			await replayStarted.promise;
			emit("ui.updated", {
				theme: "auto",
				showReasoning: false,
				permissions: "ask",
				reasoningSummaries: false,
			});
			replaySet.resolve({
				theme: "auto",
				showReasoning: false,
				permissions: "ask",
				reasoningSummaries: false,
			});
			await reloadP;
			expect(calls).toEqual([{ theme: "light" }, { theme: "auto" }]);
			expect(storeLab.ui).toEqual({
				theme: "auto",
				showReasoning: false,
				permissions: "ask",
				reasoningSummaries: false,
			});
			expect(readPendingRunTheme("auto")).toBeUndefined();
		}

		// 1. Initial ui.get returns dark while setTheme("light") is pending; when setTheme fails last, rollback lands on dark.
		storageMap.clear();
		{
			const uiGet = defer<UiPrefs>();
			const uiSet = defer<UiPrefs>();
			mockRpc((method) => (method === "ui.get" ? uiGet.promise : uiSet.promise));
			const reloadP = storeLab.reload();
			const setP = storeLab.setUi({ theme: "light" });
			expect(storeLab.ui.theme).toBe("light");
			uiGet.resolve({
				theme: "dark",
				showReasoning: false,
				permissions: "ask",
				reasoningSummaries: false,
				summaryModel: "local/s",
			});
			await reloadP;
			expect(storeLab.ui.theme).toBe("light");
			expect(storeLab.ui.showReasoning).toBe(false);
			uiSet.reject(new Error("boom"));
			await setP;
			expect(storeLab.ui.theme).toBe("dark");
			expect(storeLab.ui.summaryModel).toBe("local/s");
		}

		// 2. Rejected checkbox edit during initial load restores the engine value in both completion orders.
		storageMap.clear();
		mockRpc(() => Promise.resolve({ theme: "auto", showReasoning: true, permissions: "auto", reasoningSummaries: true }));
		await storeLab.reload();
		{
			const uiGet = defer<UiPrefs>();
			const setThemeD = defer<UiPrefs>();
			const setReasonD = defer<UiPrefs>();
			mockRpc((method, params) => {
				if (method === "ui.get") return uiGet.promise;
				if (params.theme !== undefined) return setThemeD.promise;
				return setReasonD.promise;
			});
			const reloadP = storeLab.reload();
			const pTheme = storeLab.setUi({ theme: "light" });
			const pReason = storeLab.setUi({ showReasoning: false, permissions: "full", reasoningSummaries: false });
			setThemeD.resolve({ theme: "light", showReasoning: true, permissions: "auto", reasoningSummaries: true });
			await pTheme;
			setReasonD.reject(new Error("denied"));
			await pReason;
			// Startup had permissions "auto" / reasoningSummaries true, rejected edit tried "full" / false,
			// and engine returns "ask" / true (plus showReasoning false), exercising both differing and matching cases.
			uiGet.resolve({
				theme: "dark",
				showReasoning: false,
				permissions: "ask",
				reasoningSummaries: true,
				summaryModel: "local/m",
			});
			await reloadP;
			expect(storeLab.ui.showReasoning).toBe(false);
			expect(storeLab.ui.theme).toBe("light");
			expect(storeLab.ui.permissions).toBe("ask");
			expect(storeLab.ui.reasoningSummaries).toBe(true);
			expect(storeLab.ui.summaryModel).toBe("local/m");
		}
		{
			mockRpc(() => Promise.resolve({ theme: "auto", showReasoning: true, permissions: "auto", reasoningSummaries: true }));
			await storeLab.reload();
			const uiGet = defer<UiPrefs>();
			const setReasonD = defer<UiPrefs>();
			mockRpc((method) => (method === "ui.get" ? uiGet.promise : setReasonD.promise));
			const reloadP = storeLab.reload();
			const pReason = storeLab.setUi({ showReasoning: false });
			// Engine value (true) differs from the pending edit (false); reload must keep true as rollback target.
			uiGet.resolve({
				theme: "dark",
				showReasoning: true,
				permissions: "ask",
				reasoningSummaries: false,
				summaryModel: "local/m2",
			});
			await reloadP;
			expect(storeLab.ui.showReasoning).toBe(false);
			setReasonD.reject(new Error("denied"));
			await pReason;
			expect(storeLab.ui.showReasoning).toBe(true);
			expect(storeLab.ui.theme).toBe("dark");
			expect(storeLab.ui.summaryModel).toBe("local/m2");
		}

		// 3. Reconnect omitting optional summaryModel clears the stale selection.
		{
			mockRpc(() =>
				Promise.resolve({
					theme: "dark",
					showReasoning: true,
					permissions: "auto",
					reasoningSummaries: true,
					summaryModel: "local/old",
				}),
			);
			await storeLab.reload();
			expect(storeLab.ui.summaryModel).toBe("local/old");
			mockRpc(() => Promise.resolve({ theme: "dark", showReasoning: true, permissions: "auto", reasoningSummaries: true }));
			await storeLab.reload();
			expect("summaryModel" in storeLab.ui).toBe(false);
			expect(storeLab.ui.summaryModel).toBeUndefined();
		}

		// 4. Engine ui.updated refreshes the rollback baseline while preserving any newer pending edit.
		{
			mockRpc(() => Promise.resolve({ theme: "dark", showReasoning: true, permissions: "auto", reasoningSummaries: true }));
			await storeLab.reload();
			emit("ui.updated", { theme: "light", showReasoning: false, permissions: "ask", reasoningSummaries: false });
			expect(storeLab.ui.theme).toBe("light");
			expect(storeLab.ui.showReasoning).toBe(false);

			const setAuto = defer<UiPrefs>();
			mockRpc(() => setAuto.promise);
			const pFail = storeLab.setUi({ theme: "auto" });
			setAuto.reject(new Error("fail"));
			await pFail;
			expect(storeLab.ui.theme).toBe("light");

			const setDark = defer<UiPrefs>();
			mockRpc(() => setDark.promise);
			const pInFlight = storeLab.setUi({ theme: "dark" });
			emit("ui.updated", { theme: "auto", showReasoning: true, permissions: "auto", reasoningSummaries: true });
			expect(storeLab.ui.theme).toBe("dark");
			expect(storeLab.ui.showReasoning).toBe(true);
			setDark.reject(new Error("fail2"));
			await pInFlight;
			expect(storeLab.ui.theme).toBe("auto");
		}

		// 5. Pending run-tab theme replay updates rollback target if a concurrent user theme edit fails.
		{
			storageMap.clear();
			mockRpc(() => Promise.resolve({ theme: "dark", showReasoning: true, permissions: "auto", reasoningSummaries: true }));
			await storeLab.reload();
			await saveRunTheme("light");
			const replaySet = defer<UiPrefs>();
			const userSet = defer<UiPrefs>();
			let setCount = 0;
			mockRpc((method) => {
				if (method === "ui.get") {
					return Promise.resolve({ theme: "dark", showReasoning: true, permissions: "auto", reasoningSummaries: true });
				}
				return ++setCount === 1 ? replaySet.promise : userSet.promise;
			});
			const reloadP = storeLab.reload();
			await Promise.resolve();
			await Promise.resolve();
			const userP = storeLab.setUi({ theme: "auto" });
			replaySet.resolve({ theme: "light", showReasoning: true, permissions: "auto", reasoningSummaries: true });
			await reloadP;
			expect(storeLab.ui.theme).toBe("auto");
			userSet.reject(new Error("user fail"));
			await userP;
			expect(storeLab.ui.theme).toBe("light");
		}

		// 6. Engine ui.updated emitted for a replay's own ui.set must not strand a newer run-tab choice.
		{
			storageMap.clear();
			const base: UiPrefs = { theme: "dark", showReasoning: true, permissions: "ask", reasoningSummaries: true };
			mockRpc(() => Promise.resolve(base));
			await storeLab.reload();
			await saveRunTheme("light");
			const firstReplay = defer<UiPrefs>();
			const secondReplay = defer<UiPrefs>();
			const started = defer<void>();
			const calls: Partial<UiPrefs>[] = [];
			mockRpc((method, params) => {
				if (method === "ui.get") return Promise.resolve(base);
				calls.push(params as Partial<UiPrefs>);
				if (calls.length === 1) {
					started.resolve();
					return firstReplay.promise;
				}
				return secondReplay.promise;
			});
			const reloadP = storeLab.reload();
			await started.promise;
			await saveRunTheme("auto");
			emit("ui.updated", { ...base, theme: "light" });
			firstReplay.resolve({ ...base, theme: "light" });
			await Promise.resolve();
			await Promise.resolve();
			emit("ui.updated", { ...base, theme: "auto" });
			secondReplay.resolve({ ...base, theme: "auto" });
			await reloadP;
			expect(calls).toEqual([{ theme: "light" }, { theme: "auto" }]);
			expect(storeLab.ui.theme).toBe("auto");
			expect(readPendingRunTheme("auto")).toBeUndefined();
		}

		// 7. A newer ui.updated arriving after a replay's own broadcast must not be reverted by the replay RPC result.
		{
			storageMap.clear();
			const base: UiPrefs = { theme: "dark", showReasoning: true, permissions: "ask", reasoningSummaries: true };
			mockRpc(() => Promise.resolve(base));
			await storeLab.reload();
			await saveRunTheme("light");
			const replayD = defer<UiPrefs>();
			const started = defer<void>();
			mockRpc((method) => {
				if (method === "ui.get") return Promise.resolve(base);
				started.resolve();
				return replayD.promise;
			});
			const reloadP = storeLab.reload();
			await started.promise;
			emit("ui.updated", { ...base, theme: "light", showReasoning: true });
			emit("ui.updated", { ...base, theme: "light", showReasoning: false });
			replayD.resolve({ ...base, theme: "light", showReasoning: true });
			await reloadP;
			expect(storeLab.ui.theme).toBe("light");
			expect(storeLab.ui.showReasoning).toBe(false);
		}

		// 8. A rejected workbench theme edit resumes any pending run-tab choice that arrived during an interrupted replay.
		{
			storageMap.clear();
			const base: UiPrefs = { theme: "dark", showReasoning: true, permissions: "ask", reasoningSummaries: true };
			mockRpc(() => Promise.resolve(base));
			await storeLab.reload();
			await saveRunTheme("light");
			const firstReplay = defer<UiPrefs>();
			const userEdit = defer<UiPrefs>();
			const secondReplay = defer<UiPrefs>();
			const started = defer<void>();
			const secondStarted = defer<void>();
			const calls: Partial<UiPrefs>[] = [];
			mockRpc((method, params) => {
				if (method === "ui.get") return Promise.resolve(base);
				calls.push(params as Partial<UiPrefs>);
				if (calls.length === 1) {
					started.resolve();
					return firstReplay.promise;
				}
				if (calls.length === 2) return userEdit.promise;
				secondStarted.resolve();
				return secondReplay.promise;
			});
			const reloadP = storeLab.reload();
			await started.promise;
			const userP = storeLab.setUi({ theme: "dark" });
			await saveRunTheme("auto");
			emit("ui.updated", { ...base, theme: "light" });
			firstReplay.resolve({ ...base, theme: "light" });
			await reloadP;
			expect(storeLab.ui.theme).toBe("dark");
			userEdit.reject(new Error("denied"));
			await userP;
			await secondStarted.promise;
			emit("ui.updated", { ...base, theme: "auto" });
			secondReplay.resolve({ ...base, theme: "auto" });
			await new Promise((r) => setTimeout(r, 10));
			expect(calls).toEqual([{ theme: "light" }, { theme: "dark" }, { theme: "auto" }]);
			expect(storeLab.ui.theme).toBe("auto");
			expect(readPendingRunTheme("auto")).toBeUndefined();
		}

		// 9. Reverse order: workbench edit rejects before first replay finishes; second run-tab choice still reaches engine.
		{
			storageMap.clear();
			const base: UiPrefs = { theme: "dark", showReasoning: true, permissions: "ask", reasoningSummaries: true };
			mockRpc(() => Promise.resolve(base));
			await storeLab.reload();
			await saveRunTheme("light");
			const firstReplay = defer<UiPrefs>();
			const userEdit = defer<UiPrefs>();
			const secondReplay = defer<UiPrefs>();
			const firstStarted = defer<void>();
			const secondStarted = defer<void>();
			const calls: Partial<UiPrefs>[] = [];
			mockRpc((method, params) => {
				if (method === "ui.get") return Promise.resolve(base);
				calls.push(params as Partial<UiPrefs>);
				if (calls.length === 1) {
					firstStarted.resolve();
					return firstReplay.promise;
				}
				if (calls.length === 2) return userEdit.promise;
				secondStarted.resolve();
				return secondReplay.promise;
			});
			const reloadP = storeLab.reload();
			await firstStarted.promise;
			const userP = storeLab.setUi({ theme: "auto" });
			await saveRunTheme("dark");
			userEdit.reject(new Error("denied"));
			await userP;
			// Replay is still in flight; "dark" must NOT have been acknowledged locally against the old baseline.
			expect(readPendingRunTheme("light")?.theme).toBe("dark");
			emit("ui.updated", { ...base, theme: "light" });
			firstReplay.resolve({ ...base, theme: "light" });
			await secondStarted.promise;
			emit("ui.updated", { ...base, theme: "dark" });
			secondReplay.resolve({ ...base, theme: "dark" });
			await reloadP;
			expect(calls).toEqual([{ theme: "light" }, { theme: "auto" }, { theme: "dark" }]);
			expect(storeLab.ui.theme).toBe("dark");
			expect(readPendingRunTheme("dark")).toBeUndefined();
		}

		// 10. Ordinary setUi preserves a newer ui.updated broadcast that arrived before the older RPC response resolved.
		{
			storageMap.clear();
			const base: UiPrefs = { theme: "dark", showReasoning: true, permissions: "ask", reasoningSummaries: true };
			mockRpc(() => Promise.resolve(base));
			await storeLab.reload();
			const saveD = defer<UiPrefs>();
			mockRpc(() => saveD.promise);
			const saveP = storeLab.setUi({ showReasoning: false });
			emit("ui.updated", { ...base, showReasoning: false });
			emit("ui.updated", { ...base, showReasoning: true });
			saveD.resolve({ ...base, showReasoning: false });
			await saveP;
			expect(storeLab.ui.showReasoning).toBe(true);
		}

		// 11. Disconnect during replay + pending workbench edit preserves the second run-tab choice until reconnect ui.get.
		for (const rejectReplayFirst of [true, false]) {
			storageMap.clear();
			const base: UiPrefs = { theme: "dark", showReasoning: true, permissions: "ask", reasoningSummaries: true };
			mockRpc(() => Promise.resolve(base));
			await storeLab.reload();
			await saveRunTheme("light");
			const firstReplay = defer<UiPrefs>();
			const userEdit = defer<UiPrefs>();
			const firstStarted = defer<void>();
			const writes: Partial<UiPrefs>[] = [];
			let engineTheme: UiPrefs["theme"] = "dark";
			let connected = true;
			mockRpc((method, params) => {
				if (!connected) return Promise.reject(new Error("socket closed"));
				if (method === "ui.get") return Promise.resolve({ ...base, theme: engineTheme });
				writes.push(params as Partial<UiPrefs>);
				if (writes.length === 1) {
					// Engine applies "light" before the connection drops without delivering the response.
					engineTheme = "light";
					firstStarted.resolve();
					return firstReplay.promise;
				}
				if (writes.length === 2) return userEdit.promise;
				engineTheme = (params as Partial<UiPrefs>).theme ?? engineTheme;
				const updated = { ...base, theme: engineTheme };
				emit("ui.updated", updated);
				return Promise.resolve(updated);
			});
			const reloadP = storeLab.reload();
			await firstStarted.promise;
			const userP = storeLab.setUi({ theme: "auto" });
			await saveRunTheme("dark");
			connected = false;
			if (rejectReplayFirst) {
				firstReplay.reject(new Error("socket closed"));
				userEdit.reject(new Error("socket closed"));
			} else {
				userEdit.reject(new Error("socket closed"));
				firstReplay.reject(new Error("socket closed"));
			}
			await Promise.all([reloadP, userP]);
			// Pending "dark" choice must survive disconnect unacknowledged (never acked against cached dark baseline).
			expect(readPendingRunTheme("light")?.theme).toBe("dark");
			// Reconnect establishes engine's actual "light" baseline and replays "dark" to the engine.
			connected = true;
			await storeLab.reload();
			expect(writes).toEqual([{ theme: "light" }, { theme: "auto" }, { theme: "dark" }]);
			expect(engineTheme).toBe("dark");
			expect(storeLab.ui.theme).toBe("dark");
			expect(readPendingRunTheme("dark")).toBeUndefined();
		}
	} finally {
		rpc.call = origCall;
		rpc.on = origOn;
		rpc.connect = origConnect;
		if (origStorage) Object.defineProperty(globalThis, "localStorage", origStorage);
		else delete (globalThis as Record<string, unknown>).localStorage;
		if (origSessionStorage) Object.defineProperty(globalThis, "sessionStorage", origSessionStorage);
		else delete (globalThis as Record<string, unknown>).sessionStorage;
		if (origWindow) Object.defineProperty(globalThis, "window", origWindow);
		else delete (globalThis as Record<string, unknown>).window;
	}
});
