<script lang="ts">
	/**
	 * One-line market ticker (the Option B strip from issue #1): stock tickers, the PoE2
	 * currency pairs, then AI subscription usage (Claude's 5h / weekly limits, Antigravity's
	 * model quotas) as small bars with the time left until each resets.
	 *
	 * When it's wider than the screen it scrolls itself slowly in a loop, pausing under the
	 * pointer, and it can be grabbed and dragged either way to pan. The scrolling is one
	 * requestAnimationFrame loop moving a transform (browsers stop calling it in a hidden tab),
	 * not a CSS animation, because a CSS animation's position can't be taken over by a drag. When it's wider than the screen it scrolls slowly in a loop (CSS only,
	 * pausing under the pointer); otherwise it sits still.
	 */
	import type { AiUsageProvider, AiUsageWindow, Poe2Data, StocksFeed } from '$lib/types';
	import { formatPoeValue, timeAgo } from '$lib/format';
	import { clock } from '$lib/live.svelte';

	let { stocks, poe2, usage = [] }: { stocks: StocksFeed; poe2: Poe2Data; usage?: AiUsageProvider[] } = $props();

	// A report older than this is drawn faded: the reporter (on the machine that's signed in)
	// has stopped posting, so the numbers may be out of date.
	const STALE_MS = 20 * 60_000;

	/** Usage as of now: a window whose reset time has passed is back to zero, report or not. */
	function view(w: AiUsageWindow, now: number) {
		const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : null;
		const reset = resetMs !== null && resetMs <= now;
		const used = reset ? 0 : w.usedPercent;
		// How far through the window we are, for the pace mark: usage left of it is under pace.
		const elapsed = !reset && resetMs !== null && w.windowSeconds ? Math.min(100, Math.max(0, 100 - ((resetMs - now) / (w.windowSeconds * 1000)) * 100)) : null;
		const level = used >= 90 ? 'hi' : used >= 75 ? 'mid' : 'lo';
		// An untouched pool's reset time just rolls forward with the clock; it says nothing.
		const left = !reset && resetMs !== null && used > 0 ? until(resetMs - now, resetMs) : null;
		return { used, elapsed, level, left };
	}

	function until(ms: number, at: number): string {
		const m = Math.max(1, Math.round(ms / 60_000));
		if (m < 60) return `${m}m`;
		if (m < 24 * 60) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
		const d = new Date(at);
		return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${d.toLocaleTimeString(undefined, { hour: 'numeric' })}`;
	}

	const price = (v: number | null) => (v === null ? '—' : v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
	const pct = (v: number | null) => (v === null ? '' : `${Math.abs(v).toFixed(2)}%`);
	const short = (name: string) => name.replace(/ Orb$/, '').replace(' of Kalandra', '');

	let box: HTMLElement | undefined = $state();
	let track: HTMLElement | undefined = $state();
	let firstSet: HTMLElement | undefined = $state();
	let overflow = $state(false);
	$effect(() => {
		if (!box || !firstSet) return;
		const measure = () => (overflow = !!firstSet && !!box && firstSet.offsetWidth > box.clientWidth);
		const ro = new ResizeObserver(measure);
		ro.observe(box);
		// The content changes width too, whenever the data refreshes.
		ro.observe(firstSet);
		measure();
		return () => ro.disconnect();
	});
	const usageCount = $derived(usage.reduce((n, p) => n + p.windows.length, 0));
	const secs = $derived(Math.max(30, (stocks.tickers.length + poe2.entries.length + usageCount) * 6));

	// How far the strip has moved left, in px, kept within one copy of the items: the second
	// copy follows the first, so wrapping from one copy's width back to 0 is seamless.
	let offset = 0;
	let hovering = false;
	let drag: { pointerId: number; startX: number; startOffset: number } | null = null;
	let dragging = $state(false);

	const wrap = (x: number, w: number) => ((x % w) + w) % w;
	function place() {
		if (track) track.style.transform = overflow ? `translate3d(${-offset}px, 0, 0)` : '';
	}

	$effect(() => {
		if (!overflow || !firstSet) {
			offset = 0;
			place();
			return;
		}
		const set = firstSet;
		const perSecond = () => set.offsetWidth / secs;
		const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
		let last = performance.now();
		let raf = requestAnimationFrame(function frame(now) {
			// Capped so coming back to a tab doesn't jump the strip by however long it was away.
			const dt = Math.min(now - last, 100) / 1000;
			last = now;
			if (!drag && !hovering && !reduceMotion.matches) {
				offset = wrap(offset + perSecond() * dt, set.offsetWidth);
				place();
			}
			raf = requestAnimationFrame(frame);
		});
		place();
		return () => cancelAnimationFrame(raf);
	});

	function onPointerDown(e: PointerEvent) {
		if (!overflow || !box || (e.pointerType === 'mouse' && e.button !== 0)) return;
		drag = { pointerId: e.pointerId, startX: e.clientX, startOffset: offset };
		dragging = true;
		box.setPointerCapture(e.pointerId);
		e.preventDefault();
	}
	function onPointerMove(e: PointerEvent) {
		if (!drag || e.pointerId !== drag.pointerId || !firstSet) return;
		offset = wrap(drag.startOffset - (e.clientX - drag.startX), firstSet.offsetWidth);
		place();
	}
	function endDrag(e: PointerEvent) {
		if (!drag || e.pointerId !== drag.pointerId) return;
		drag = null;
		dragging = false;
		// A finger has no hover to keep it paused afterwards; a mouse still over the strip does.
		if (e.pointerType !== 'mouse') hovering = false;
	}
</script>

{#snippet items()}
	{#if stocks.tickers.length}<span class="grp first">Markets</span>{/if}
	{#each stocks.tickers as t (t.id)}
		{@const up = (t.lastChangePercent ?? 0) >= 0}
		<span class="it"><b>{t.label}</b><span class="p">{price(t.lastPrice)}</span><span class="c" class:up class:dn={!up}>{up ? '▲' : '▼'} {pct(t.lastChangePercent)}</span></span>
	{/each}
	{#if poe2.entries.length}
		<span class="grp">PoE2{poe2.leagueName ? ` · ${poe2.leagueName}` : ''}</span>
		{#each poe2.entries as e (e.id)}
			{@const up = (e.lastChange24h ?? 0) >= 0}
			<span class="it"><b>{short(e.baseName)} → {short(e.quoteName)}</b><span class="p">{e.lastRate === null ? '—' : formatPoeValue(e.lastRate)}</span>{#if e.lastChange24h !== null}<span class="c" class:up class:dn={!up}>{up ? '▲' : '▼'} {pct(e.lastChange24h)}</span>{/if}</span>
		{/each}
	{/if}
	{#each usage as p (p.provider)}
		{@const stale = clock.now - Date.parse(p.reportedAt) > STALE_MS}
		<span class="grp" class:first={!stocks.tickers.length && !poe2.entries.length && p === usage[0]} class:stale title={stale ? `Last reported ${timeAgo(p.reportedAt)}` : undefined}>{p.label}</span>
		{#each p.windows as w (w.id)}
			{@const v = view(w, clock.now)}
			<span class="it use" class:stale title={v.elapsed !== null ? `${Math.round(v.elapsed)}% of this window has passed` : undefined}>
				<b>{w.label}</b>
				<span class="bar" aria-hidden="true"><span class="fill {v.level}" style:width="{v.used}%"></span>{#if v.elapsed !== null}<span class="pace" style:left="{v.elapsed}%"></span>{/if}</span>
				<span class="p {v.level}">{Math.round(v.used)}%</span>
				{#if v.left}<span class="r">↻ {v.left}</span>{/if}
			</span>
		{/each}
	{/each}
{/snippet}

<div
	class="ticker"
	class:pannable={overflow}
	class:dragging
	bind:this={box}
	role="marquee"
	onpointerenter={(e) => e.pointerType === 'mouse' && (hovering = true)}
	onpointerleave={(e) => e.pointerType === 'mouse' && (hovering = false)}
	onpointerdown={onPointerDown}
	onpointermove={onPointerMove}
	onpointerup={endDrag}
	onpointercancel={endDrag}
>
	<div class="track" bind:this={track}>
		<div class="set" bind:this={firstSet}>{@render items()}</div>
		{#if overflow}<div class="set" aria-hidden="true">{@render items()}</div>{/if}
	</div>
</div>

<style>
	.ticker {
		position: relative;
		flex: none;
		height: 34px;
		overflow: hidden;
		border-top: 1px solid var(--bd);
		border-bottom: 1px solid var(--bd);
		mask-image: linear-gradient(90deg, transparent, #000 24px, #000 calc(100% - 24px), transparent);
	}
	.ticker.pannable {
		cursor: grab;
		user-select: none;
		-webkit-user-select: none;
		/* Sideways drags pan the strip; vertical ones still scroll whatever is around it. */
		touch-action: pan-y;
	}
	.ticker.dragging {
		cursor: grabbing;
	}
	.track {
		display: flex;
		height: 100%;
		width: max-content;
		will-change: transform;
	}
	.set {
		display: flex;
		align-items: center;
		gap: 26px;
		padding: 0 26px 0 14px;
		white-space: nowrap;
	}
	.it {
		display: flex;
		align-items: baseline;
		gap: 7px;
		font-size: 12.5px;
	}
	.it b {
		font-weight: 600;
	}
	.p {
		font-family: var(--mono);
		font-size: 12px;
		color: var(--tx2);
	}
	.c {
		font-family: var(--mono);
		font-size: 11.5px;
	}
	.up {
		color: var(--up);
	}
	.dn {
		color: var(--dn);
	}
	.bar {
		position: relative;
		align-self: center;
		width: 46px;
		height: 6px;
		border-radius: 3px;
		background: var(--s3);
		overflow: hidden;
	}
	.fill {
		position: absolute;
		inset: 0 auto 0 0;
		border-radius: 3px;
		background: var(--tx3);
	}
	.fill.mid {
		background: var(--c-wire);
	}
	.fill.hi {
		background: var(--dn);
	}
	.pace {
		position: absolute;
		top: 0;
		bottom: 0;
		width: 2px;
		margin-left: -1px;
		background: var(--tx);
		opacity: 0.55;
	}
	.p.mid {
		color: var(--c-wire);
	}
	.p.hi {
		color: var(--dn);
	}
	.r {
		font-family: var(--mono);
		font-size: 11px;
		color: var(--tx3);
	}
	.stale {
		opacity: 0.45;
	}
	.grp.first {
		padding-left: 0;
		border-left: 0;
	}
	.grp {
		padding-left: 26px;
		border-left: 1px solid var(--bd);
		font-size: 10.5px;
		font-weight: 700;
		letter-spacing: 0.1em;
		text-transform: uppercase;
		color: var(--tx3);
	}
</style>
