<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { fade, fly } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import { CalendarDays } from 'lucide-svelte';
	import type { Departure } from '$lib/types';
	import * as ferryService from '$lib/services/ferry';

	let {
		stopId,
		stopName,
		departures,
		destination,
		driveTimeSeconds,
		now,
		onclose
	}: {
		stopId: string;
		stopName: string;
		// The rolling window (2 hours back, 48 hours ahead), already filtered
		// to the selected destination by the parent.
		departures: Departure[];
		// Destination filter to apply to a custom date's departures, which
		// this sheet fetches itself.
		destination: string | null;
		driveTimeSeconds: number | null;
		now: number;
		onclose: () => void;
	} = $props();

	// A picked date ('YYYY-MM-DD', local time) replaces the rolling window
	// with that one day's departures, only within this sheet. Clearing it
	// returns to the rolling window.
	let customDate = $state<string | null>(null);
	let dateDepartures = $state<Departure[]>([]);
	let loadingDate = $state(false);
	let dateInput: HTMLInputElement | undefined = $state();
	let listEl: HTMLDivElement | undefined = $state();

	function localDateKey(date: Date): string {
		const y = date.getFullYear();
		const m = String(date.getMonth() + 1).padStart(2, '0');
		const d = String(date.getDate()).padStart(2, '0');
		return `${y}-${m}-${d}`;
	}

	let todayKey = $derived(localDateKey(new Date(now)));

	let shown = $derived.by((): Departure[] => {
		if (customDate === null) return departures;
		return destination === null
			? dateDepartures
			: dateDepartures.filter((d) => d.destination === destination);
	});

	// Margins against "now" only make sense for the rolling window; for an
	// arbitrary picked date they'd be meaningless "+73t" numbers.
	let showMargins = $derived(driveTimeSeconds !== null && customDate === null);

	async function pickDate(value: string) {
		if (!value) return;
		customDate = value;
		loadingDate = true;
		dateDepartures = [];
		const [y, m, d] = value.split('-').map(Number);
		const start = new Date(y, m - 1, d, 0, 0, 0);
		const end = new Date(y, m - 1, d + 1, 0, 0, 0);
		const result = await ferryService.departures(stopId, {
			start,
			timeRangeSeconds: Math.round((end.getTime() - start.getTime()) / 1000)
		});
		// Ignore a stale response if the user picked another date (or
		// cleared it) while this one was loading.
		if (customDate !== value) return;
		dateDepartures = result.filter((dep) => dep.time >= start && dep.time < end);
		loadingDate = false;
		await tick();
		if (value === todayKey) scrollToNext();
		else listEl?.scrollTo({ top: 0 });
	}

	async function clearDate() {
		customDate = null;
		dateDepartures = [];
		loadingDate = false;
		if (dateInput) dateInput.value = '';
		await tick();
		scrollToNext();
	}

	function openPicker() {
		// The transparent <input type="date"> covers the button, so a tap on
		// mobile opens the native picker directly; showPicker() covers
		// desktop browsers where clicking the field only focuses it.
		try {
			dateInput?.showPicker?.();
		} catch {
			/* not allowed / unsupported: the overlaid input still works */
		}
	}

	function isPast(d: Departure): boolean {
		return d.time.getTime() < now;
	}

	function timeStr(d: Departure): string {
		return d.time.toLocaleTimeString('no-NO', { hour: '2-digit', minute: '2-digit' });
	}

	function dayLabel(key: string): string {
		if (key === todayKey) return 'I dag';
		const tomorrow = new Date(now);
		tomorrow.setDate(tomorrow.getDate() + 1);
		if (key === localDateKey(tomorrow)) return 'I morgen';
		const [y, m, d] = key.split('-').map(Number);
		const label = new Date(y, m - 1, d).toLocaleDateString('no-NO', {
			weekday: 'long',
			day: 'numeric',
			month: 'long'
		});
		return label.charAt(0).toUpperCase() + label.slice(1);
	}

	function chipLabel(key: string): string {
		const [y, m, d] = key.split('-').map(Number);
		const date = new Date(y, m - 1, d);
		const rel = dayLabel(key);
		const full = date.toLocaleDateString('no-NO', { weekday: 'short', day: 'numeric', month: 'short' });
		return rel === 'I dag' || rel === 'I morgen' ? `${rel} (${full})` : full;
	}

	function marginSeconds(d: Departure): number | null {
		if (driveTimeSeconds === null) return null;
		return Math.round((d.time.getTime() - now) / 1000) - driveTimeSeconds;
	}

	function marginLabel(d: Departure): string {
		const margin = marginSeconds(d);
		if (margin === null) return '';
		if (Math.abs(margin) < 60) return 'Nå!';
		const h = Math.floor(Math.abs(margin) / 3600);
		const m = Math.round((Math.abs(margin) % 3600) / 60);
		const formatted = h > 0 ? `${h}t ${m}m` : `${m}m`;
		return margin < 0 ? `−${formatted}` : `+${formatted}`;
	}

	function marginColor(d: Departure): string {
		if (driveTimeSeconds === null) return 'transparent';
		if (isPast(d)) return 'rgba(255,255,255,0.24)';
		const margin = marginSeconds(d)!;
		if (margin < 120) return '#ef4444';
		if (margin < 300) return '#f59e0b';
		return '#4ade80';
	}

	let nextIndex = $derived(shown.findIndex((d) => !isPast(d)));

	// Rows grouped under a header per calendar day.
	let groups = $derived.by(() => {
		const out: { key: string; rows: { d: Departure; i: number }[] }[] = [];
		shown.forEach((d, i) => {
			const key = localDateKey(d.time);
			if (out.length === 0 || out[out.length - 1].key !== key) out.push({ key, rows: [] });
			out[out.length - 1].rows.push({ d, i });
		});
		return out;
	});

	// With two hours of past departures above it, the next departure can
	// start off-screen; bring it near the top, keeping a past one or two in
	// view for context.
	function scrollToNext() {
		if (!listEl) return;
		const next = listEl.querySelector<HTMLElement>('.row.next');
		if (!next) return;
		// Land on a whole row just below the sticky day header: show the
		// one before the next departure (if it's a row, not a header) too.
		const header = listEl.querySelector<HTMLElement>('.day-header');
		const headerH = header?.offsetHeight ?? 0;
		const prev = next.previousElementSibling as HTMLElement | null;
		const anchor = prev?.classList.contains('row') ? prev : next;
		listEl.scrollTo({ top: Math.max(0, anchor.offsetTop - listEl.offsetTop - headerH - 2) });
	}

	onMount(async () => {
		await tick();
		scrollToNext();
	});
</script>

<div
	class="backdrop"
	onclick={onclose}
	onkeydown={(e) => e.key === 'Escape' && onclose()}
	role="button"
	tabindex="0"
	transition:fade={{ duration: 180 }}
>
	<div
		class="sheet"
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => e.stopPropagation()}
		role="dialog"
		aria-modal="true"
		tabindex="-1"
		transition:fly={{ y: 300, duration: 220, easing: cubicOut }}
	>
		<div class="header">
			<h2>{stopName}</h2>
			<button class="close" onclick={onclose} aria-label="Lukk">✕</button>
		</div>
		<div class="toolbar">
			{#if customDate === null}
				<span class="window-label">Neste 48 timer</span>
			{:else}
				<span class="date-chip">
					<CalendarDays size={14} />
					{chipLabel(customDate)}
					<button class="chip-clear" onclick={clearDate} aria-label="Fjern valgt dato">✕</button>
				</span>
			{/if}
			<span class="date-button">
				<CalendarDays size={15} />
				{customDate === null ? 'Velg dato' : 'Endre'}
				<input
					bind:this={dateInput}
					type="date"
					min={todayKey}
					aria-label="Velg dato"
					onclick={openPicker}
					onchange={(e) => pickDate(e.currentTarget.value)}
				/>
			</span>
		</div>
		<div class="list" bind:this={listEl}>
			{#if loadingDate}
				<p class="empty">Henter avganger…</p>
			{:else}
				{#each groups as group (group.key)}
					<div class="day-header">{dayLabel(group.key)}</div>
					{#each group.rows as { d, i } (d.time.getTime() + (d.destination ?? ''))}
						<div class="row" class:next={i === nextIndex} class:past={isPast(d)}>
							<span class="time">{timeStr(d)}</span>
							<span class="arrow">→</span>
							<span class="destination">{d.destination ?? '—'}</span>
							{#if showMargins}
								<span class="margin" style:color={marginColor(d)}>{marginLabel(d)}</span>
							{/if}
						</div>
					{/each}
				{:else}
					<p class="empty">
						{customDate === null ? 'Ingen avganger funnet.' : 'Ingen avganger denne dagen.'}
					</p>
				{/each}
			{/if}
		</div>
	</div>
</div>

<style>
	.backdrop {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.5);
		display: flex;
		align-items: flex-end;
		z-index: 10;
		overscroll-behavior: contain;
	}

	.sheet {
		width: 100%;
		max-height: 75vh;
		background: #111827;
		border-radius: 20px 20px 0 0;
		padding: 18px 0 20px;
		display: flex;
		flex-direction: column;
		color: white;
		overscroll-behavior: contain;
		touch-action: pan-y;
	}

	.header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin: 0 12px 6px 20px;
	}

	h2 {
		margin: 0;
		font-size: 16px;
		font-weight: 600;
	}

	.close {
		background: none;
		border: none;
		color: rgba(255, 255, 255, 0.5);
		font-size: 18px;
		line-height: 1;
		padding: 8px;
		cursor: pointer;
	}

	.toolbar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		margin: 0 16px 10px 20px;
		min-height: 34px;
	}

	.window-label {
		font-size: 12px;
		color: rgba(255, 255, 255, 0.45);
	}

	.date-chip {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		background: #1d4ed8;
		border-radius: 999px;
		padding: 4px 4px 4px 12px;
		font-size: 13px;
		font-weight: 600;
		white-space: nowrap;
	}

	.chip-clear {
		background: rgba(255, 255, 255, 0.18);
		border: none;
		border-radius: 999px;
		color: white;
		width: 24px;
		height: 24px;
		font-size: 12px;
		line-height: 1;
		cursor: pointer;
	}

	.date-button {
		position: relative;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		background: #1f2937;
		border-radius: 10px;
		padding: 8px 12px;
		font-size: 13px;
		font-weight: 600;
		color: rgba(255, 255, 255, 0.85);
		white-space: nowrap;
		cursor: pointer;
	}

	/* Invisible native date field stretched over the button. */
	.date-button input {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		opacity: 0;
		cursor: pointer;
		border: none;
		padding: 0;
		margin: 0;
		font-size: 16px; /* avoids iOS zoom-on-focus */
	}

	.list {
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 0 12px;
	}

	.day-header {
		position: sticky;
		top: 0;
		z-index: 1;
		background: #111827;
		padding: 10px 14px 6px;
		font-size: 12px;
		font-weight: 700;
		letter-spacing: 0.02em;
		text-transform: uppercase;
		color: rgba(255, 255, 255, 0.5);
	}

	.row {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 10px 14px;
		margin: 2px 0;
		border-radius: 8px;
	}

	.row.next {
		background: rgba(29, 78, 216, 0.25);
	}

	.time {
		font-variant-numeric: tabular-nums;
		font-size: 17px;
	}

	.row.next .time {
		font-weight: 700;
	}

	.row.past .time,
	.row.past .destination {
		color: rgba(255, 255, 255, 0.3);
	}

	.arrow {
		color: rgba(255, 255, 255, 0.38);
		font-size: 14px;
	}

	.destination {
		flex: 1;
		font-size: 15px;
		color: rgba(255, 255, 255, 0.7);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.margin {
		font-size: 13px;
		font-weight: 600;
	}

	.empty {
		text-align: center;
		color: rgba(255, 255, 255, 0.38);
		padding: 20px;
	}
</style>
