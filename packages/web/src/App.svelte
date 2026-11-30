<script lang="ts">
	import { onMount } from "svelte";
	import { applyDocumentTheme } from "./lib/theme.ts";
	import { lab } from "./lib/store.svelte.ts";
	import { mac } from "./lib/places.ts";
	import Rail from "./components/Rail.svelte";
	import RunSheet from "./components/RunSheet.svelte";
	import Start from "./components/Start.svelte";
	import Workbench from "./components/Workbench.svelte";
	import Palette from "./components/Palette.svelte";
	import ModelServices from "./components/ModelServices.svelte";
	import DeviceRequest from "./components/DeviceRequest.svelte";
	import JoinLab from "./components/JoinLab.svelte";
	import Settings from "./components/Settings.svelte";
	import Confirm from "./components/Confirm.svelte";
	import ContextMenu from "./components/ContextMenu.svelte";
	import { groups } from "./lib/layout.ts";
	import AppPane from "./components/panes/AppPane.svelte";

	const desktop = typeof window !== "undefined" && "labDesktop" in window;

	// The workbench's share of the width, dragged at its edge and remembered.
	let benchWidth = $state(46);
	onMount(() => {
		try {
			benchWidth = Number(localStorage.getItem("enrichedlab.benchWidth")) || 46;
		} catch {
			// Storage blocked: the default width.
		}
		void lab.init();
		const offFull = window.labDesktop?.onFullscreen?.((on) => document.documentElement.classList.toggle("fullscreen", on));
		const offCommand = window.labDesktop?.onCommand?.(command);
		return () => {
			offFull?.();
			offCommand?.();
		};
	});

	/** The menu bar's commands (and the same shortcuts in a browser, below). */
	function command(id: string) {
		if (id === "new-session") lab.beginNew();
		else if (id === "palette") lab.palette = !lab.palette;
		else if (id === "settings") lab.settings = true;
		else if (id === "services") lab.services = true;
		else if (id === "add-lab") lab.join = {};
		else if (id === "toggle-sidebar") lab.sidebar = !lab.sidebar;
		else if (id === "toggle-workbench") lab.current && lab.toggleWorkbench();
		else if (id === "new-terminal") lab.current && lab.openPane("terminal");
		else if (id === "close-pane") {
			// The group last used, else the first with tabs.
			const all = groups(lab.layout).filter((g) => g.tabs.length);
			const active = (all.find((g) => g.id === lab.lastGroup) ?? all[0])?.active;
			if (lab.workbench && lab.current && active) lab.closePane(active);
			else window.labDesktop?.closeWindow?.();
		} else if (id.startsWith("theme-")) void lab.setTheme(id.slice(6) as "auto" | "light" | "dark");
		else if (id === "rename") lab.startRename();
		else if (id === "stop") lab.busy && lab.cancel();
		else if (id === "compact") lab.current && void lab.compact();
		else if (id === "undo-files") lab.current && void lab.undo();
		else if (id === "reveal") lab.summary && lab.reveal(lab.summary.cwd);
	}

	function dragBench(e: PointerEvent) {
		const handle = e.currentTarget as HTMLElement;
		handle.setPointerCapture(e.pointerId);
		const move = (ev: PointerEvent) => {
			benchWidth = Math.min(72, Math.max(28, ((window.innerWidth - ev.clientX) / window.innerWidth) * 100));
		};
		const up = () => {
			handle.removeEventListener("pointermove", move);
			try {
				localStorage.setItem("enrichedlab.benchWidth", String(Math.round(benchWidth)));
			} catch {
				// Not remembered.
			}
		};
		handle.addEventListener("pointermove", move);
		handle.addEventListener("pointerup", up, { once: true });
	}

	// In the desktop app the menu bar owns these shortcuts; in a browser the page handles them.
	function keys(e: KeyboardEvent) {
		if (desktop) return;
		const mod = mac ? e.metaKey : e.ctrlKey;
		const key = e.key.toLowerCase();
		const run = (id: string) => (e.preventDefault(), command(id));
		if (mod && key === "k") run("palette");
		else if (mod && e.key === "\\") run("toggle-workbench");
		else if (mod && e.key === ",") run("settings");
		else if (mod && e.key === ".") run("stop");
		else if (e.ctrlKey && e.key === "`") run("new-terminal");
		else if (mod && e.shiftKey && key === "s") run("toggle-sidebar");
	}

	$effect(() => {
		applyDocumentTheme(lab.ui.theme);
		window.labDesktop?.setTheme?.(lab.ui.theme);
	});

	let toast: HTMLElement | undefined = $state();
	$effect(() => {
		const text = lab.lost ? "lost" : lab.flash;
		if (!toast?.showPopover) return;
		// Shown again on each new message, so it lands above a sheet opened after the last one.
		if (toast.matches(":popover-open")) toast.hidePopover();
		if (text) toast.showPopover();
	});

	// 861 to 983 px: the sidebar steps aside while the workbench is open (lab.sidebar).
	$effect(() => {
		const query = window.matchMedia("(min-width: 861px) and (max-width: 983px)");
		const update = () => (lab.compactWindow = query.matches);
		update();
		query.addEventListener("change", update);
		return () => query.removeEventListener("change", update);
	});

	$effect(() => {
		window.labDesktop?.menuState?.({ session: Boolean(lab.current), busy: lab.busy, sidebar: lab.sidebar, workbench: lab.workbench, undoable: Boolean(lab.status?.undoable?.length) });
	});

	$effect(() => {
		document.title = lab.summary ? `${lab.summary.title} · EnrichedLab` : "EnrichedLab";
	});

	const benchOpen = $derived(Boolean(lab.workbench && lab.current));
</script>

<svelte:window onkeydown={keys} />

{#if lab.embed}
	<!-- One app, for a native window's pane: the same bridge and consent as the workbench's App pane. -->
	<div class="embed">
		{#key `${lab.embed.app}:${lab.current ?? ""}`}
			{#if !lab.embed.session || lab.current === lab.embed.session}
				<AppPane id={lab.embed.app} active={true} />
			{/if}
		{/key}
	</div>
{:else}
<div class="shell" class:desktop class:mac class:bench={benchOpen} class:no-rail={!lab.sidebar} style:--bench={`${benchWidth}%`}>
	<Rail bind:open={lab.drawer} />
	<main class="main">
		{#if lab.current}
			<RunSheet onMenu={() => (lab.drawer = true)} />
		{:else}
			<Start onMenu={() => (lab.drawer = true)} />
		{/if}
	</main>
	{#if benchOpen}
		<div class="gutter" role="separator" aria-orientation="vertical" aria-label="Resize the workbench" onpointerdown={dragBench}></div>
	{/if}
	<!-- Mounted for the whole session, hidden when closed, so its terminals and apps keep running. -->
	{#if lab.current}
		<Workbench />
	{/if}
	<Palette />
	<ModelServices bind:open={lab.services} />
	<DeviceRequest />
	<JoinLab />
	<Settings />
	<Confirm />
	<ContextMenu />
	<!-- A popover, so it shows above an open sheet (a modal dialog sits in the top layer, over any z-index). -->
	<p class="status" role="status" popover="manual" bind:this={toast}>
		{#if lab.lost}Reconnecting to the engine…{:else if lab.flash}{lab.flash}{#if lab.flashUrl}&nbsp;<a href={lab.flashUrl} target="_blank" rel="noopener noreferrer">Open</a>{/if}{/if}
	</p>
</div>
{/if}

<style>
	.embed {
		position: fixed;
		inset: 0;
		display: flex;
		background: var(--canvas);
	}
	.shell {
		display: grid;
		grid-template-columns: var(--rail-width) minmax(0, 1fr);
		grid-template-rows: 100%;
		height: 100%;
		overflow: clip;
		background: var(--canvas);
	}
	.shell.bench {
		grid-template-columns: var(--rail-width) minmax(360px, 1fr) 0 minmax(360px, var(--bench));
	}
	/* The hidden sidebar leaves the grid, so the columns start at the session. */
	.shell.no-rail {
		grid-template-columns: minmax(0, 1fr);
	}
	.shell.no-rail.bench {
		grid-template-columns: minmax(360px, 1fr) 0 minmax(360px, var(--bench));
	}
	.shell.no-rail .main {
		border-left: 0;
	}
	.main {
		min-width: 0;
		display: flex;
		flex-direction: column;
		background: var(--canvas);
		border-left: 1px solid var(--rule);
	}
	.gutter {
		position: relative;
		z-index: 5;
		cursor: col-resize;
		touch-action: none;
	}
	.gutter::after {
		content: "";
		position: absolute;
		inset: 0 -4px;
	}
	.status {
		position: fixed;
		inset: auto auto 24px 50%;
		color: var(--text);
		z-index: 60;
		max-width: min(560px, calc(100vw - 32px));
		margin: 0;
		padding: 9px 14px;
		transform: translateX(-50%);
		border-radius: var(--radius);
		border: 1px solid var(--rule);
		background: var(--raised);
		box-shadow: var(--shadow);
		font-size: 13px;
		animation: rise 180ms var(--ease-out);
	}
	@keyframes rise {
		from {
			opacity: 0;
			transform: translate(-50%, 6px);
		}
	}
	/*
	 * The workbench stays beside the session while both fit at 360 px: from 984 px with the sidebar, from 720 px
	 * without it (under 861 px the sidebar is a drawer). Narrower than that it floats over the session
	 * (Workbench.svelte), so a half-screen window still shows the agent working next to its browser or terminal.
	 */
	@media (min-width: 861px) and (max-width: 983px) {
		.shell.bench {
			grid-template-columns: var(--rail-width) minmax(0, 1fr);
		}
		.shell.bench:not(.no-rail) .gutter {
			display: none;
		}
	}
	@media (max-width: 860px) {
		.shell,
		.shell.no-rail {
			grid-template-columns: minmax(0, 1fr);
		}
		.shell.bench,
		.shell.no-rail.bench {
			grid-template-columns: minmax(360px, 1fr) 0 minmax(360px, var(--bench));
		}
		.main {
			border-left: 0;
		}
	}
	@media (max-width: 719px) {
		.shell.bench,
		.shell.no-rail.bench {
			grid-template-columns: minmax(0, 1fr);
		}
		.shell.bench .gutter {
			display: none;
		}
	}
</style>
