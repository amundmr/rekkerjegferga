<script lang="ts">
	import { onMount } from 'svelte';
	import { Car, ChevronDown, MapPin, Search, Star } from 'lucide-svelte';
	import GoogleMap from '$lib/components/GoogleMap.svelte';
	import DepartureSheet from '$lib/components/DepartureSheet.svelte';
	import PortSwitcher from '$lib/components/PortSwitcher.svelte';
	import OverflowMenu from '$lib/components/OverflowMenu.svelte';
	import InfoDialog from '$lib/components/InfoDialog.svelte';
	import ContributeDialog from '$lib/components/ContributeDialog.svelte';
	import CustomOriginBanner from '$lib/components/CustomOriginBanner.svelte';
	import FavouritesSheet from '$lib/components/FavouritesSheet.svelte';
	import DestinationSwitcher from '$lib/components/DestinationSwitcher.svelte';
	import * as ferryService from '$lib/services/ferry';
	import * as driveTimeService from '$lib/services/driveTime';
	import * as favouritesService from '$lib/services/favourites';
	import * as destinationPreferenceService from '$lib/services/destinationPreference';
	import { haversineMeters, type Departure, type FerryStop, type LatLng } from '$lib/types';

	const MY_LOCATION_ICON =
		'data:image/svg+xml;charset=UTF-8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24">' +
				'<circle cx="12" cy="12" r="12" fill="white"/>' +
				'<circle cx="12" cy="12" r="7" fill="#4285F4"/>' +
				'</svg>'
		);

	// Shown centered/zoomed to fit all of Norway when geolocation fails
	// entirely, so the app is still usable via "Egendefinert startpunkt"
	// rather than being stuck unusable with no map at all.
	const NORWAY_FALLBACK: LatLng = { lat: 64.5, lng: 13.5 };
	const NORWAY_ZOOM = 4;

	const CUSTOM_ORIGIN_ICON =
		'data:image/svg+xml;charset=UTF-8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24">' +
				'<circle cx="12" cy="12" r="12" fill="white"/>' +
				'<circle cx="12" cy="12" r="7" fill="#ef4444"/>' +
				'</svg>'
		);

	let sheetOpen = $state(false);
	let infoOpen = $state(false);
	let contributeOpen = $state(false);
	let favouritesOpen = $state(false);

	let favourites = $state<Record<string, string>>({});
	let destinationPrefs: Record<string, string> = {};
	let selectedDestination = $state<string | null>(null);

	let position = $state<LatLng | null>(null);
	let locationError = $state<string | null>(null);
	let usingApproximateLocation = $state(false);
	let locationWarningDismissed = $state(false);

	// Two-step picker: while `customOriginMode && !originPlaced`, the
	// crosshair follows the map (`pendingOrigin`) but nothing is committed —
	// no network calls, no marker — so the user can freely pan/zoom to find
	// a spot. Pressing "Plasser nål" commits `pendingOrigin` into
	// `customOrigin`, which is what actually drives calculations from then on.
	let customOriginMode = $state(false);
	let originPlaced = $state(false);
	let pendingOrigin = $state<LatLng | null>(null);
	let customOrigin = $state<LatLng | null>(null);
	let suppressNextIdle = false;
	let mapComponent: GoogleMap | undefined = $state();

	let stops = $state<FerryStop[]>([]);
	let selectedIndex = $state(0);
	let loadingStops = $state(false);

	let departures = $state<Departure[]>([]);
	let driveTimeSeconds = $state<number | null>(null);
	let distanceMeters = $state<number | null>(null);
	let route = $state<LatLng[]>([]);

	let selectedStop = $derived(stops[selectedIndex] as FerryStop | undefined);

	// "Søk etter fergekaier her": once the user pans/zooms the map away from
	// where the app last put it, a button offers to list every car-ferry port
	// in the visible area instead of only the nearest ones. In that mode
	// routes must reach the chosen port by road alone (no other ferry first).
	let areaMode = $state(false);
	let areaSearchVisible = $state(false);
	let areaSearching = $state(false);
	let areaNotice = $state<string | null>(null);
	let noFerryFreeRoute = $state(false);
	// The camera the app itself last settled on (initial view, programmatic
	// moves, or the area just searched); the search button appears when the
	// user's camera differs meaningfully from it.
	let refCamera: { center: LatLng; zoom: number } | null = null;
	// Larger than this (in degrees) and the search gets slow and heavy;
	// ask the user to zoom in instead.
	const MAX_AREA_LAT_SPAN = 2.5;
	const MAX_AREA_LNG_SPAN = 5;

	// Above this speed we treat the user as actively driving rather than
	// standing still. GPS speed is noisy, so this is a coarse threshold, not
	// a precise cutoff.
	const DRIVING_SPEED_KMH = 20;
	let speedKmh = $state<number | null>(null);
	// Only meaningful when driving from the real device position — a custom
	// origin's drive time isn't tied to the user's own movement at all.
	let isDriving = $derived(customOrigin === null && (speedKmh ?? 0) > DRIVING_SPEED_KMH);

	// `now` ticks every second and drives departure-selection logic (which
	// departure counts as "next"), which must stay accurate regardless of
	// display. `displayNow` is what the margin numbers are actually rendered
	// from: while driving, watching the seconds visibly tick down is
	// stressful and the number barely means anything between refreshes
	// anyway, so it holds steady and only jumps when drive time is actually
	// recalculated (see refreshDriveTime / shouldRefreshDriveTime below).
	let now = $state(Date.now());
	let displayNow = $state(Date.now());
	onMount(() => {
		const ticker = setInterval(() => {
			now = Date.now();
			if (!isDriving) displayNow = now;
		}, 1000);
		return () => clearInterval(ticker);
	});

	onMount(() => {
		favourites = favouritesService.load();
		destinationPrefs = destinationPreferenceService.load();
	});

	let arrival = $derived(driveTimeSeconds !== null ? now + driveTimeSeconds * 1000 : null);

	let distinctDestinations = $derived.by((): string[] => {
		const seen = new Set<string>();
		for (const d of departures) if (d.destination) seen.add(d.destination);
		return [...seen];
	});

	let visibleDepartures = $derived(
		selectedDestination === null
			? departures
			: departures.filter((d) => d.destination === selectedDestination)
	);

	let nextDep = $derived.by((): Departure | null => {
		if (arrival === null) return null;
		for (const d of visibleDepartures) {
			if (d.time.getTime() >= arrival) return d;
		}
		return null;
	});

	let prevDep = $derived.by((): Departure | null => {
		if (arrival === null) return null;
		let last: Departure | null = null;
		for (const d of visibleDepartures) {
			if (d.time.getTime() < arrival) last = d;
		}
		return last;
	});

	function marginFor(dep: Departure | null): number | null {
		if (driveTimeSeconds === null || dep === null) return null;
		return Math.round((dep.time.getTime() - displayNow) / 1000) - driveTimeSeconds;
	}

	function formatMargin(seconds: number | null): string {
		if (seconds === null) return '—';
		const sign = seconds < 0 ? '−' : '+';
		const abs = Math.abs(seconds);
		if (abs < 60) return `${sign}${abs}s`;
		return `${sign}${Math.round(abs / 60)} min`;
	}

	function formatClock(date: Date | undefined | null): string {
		if (!date) return '—:—';
		return date.toLocaleTimeString('no-NO', { hour: '2-digit', minute: '2-digit' });
	}

	function formatDriveTime(seconds: number | null): string {
		if (seconds === null) return '';
		const h = Math.floor(seconds / 3600);
		const m = Math.round((seconds % 3600) / 60);
		if (h === 0) return `${m}m`;
		if (m === 0) return `${h}h`;
		return `${h}h ${m}m`;
	}

	function sortStops(list: FerryStop[]): FerryStop[] {
		return [...list].sort((a, b) => {
			const aFav = a.id in favourites;
			const bFav = b.id in favourites;
			if (aFav !== bFav) return aFav ? -1 : 1;
			return a.distanceMeters - b.distanceMeters;
		});
	}

	// The point drive time is measured from: the custom origin if one is
	// placed, else the device position — but never the whole-Norway
	// fallback view, which is just a map center, not a real location.
	function routingOrigin(): LatLng | null {
		if (customOrigin) return customOrigin;
		if (position && position !== NORWAY_FALLBACK) return position;
		return null;
	}

	async function loadStopsFor(lat: number, lng: number) {
		areaMode = false;
		areaNotice = null;
		noFerryFreeRoute = false;
		distanceMeters = null;
		loadingStops = true;
		const result = await ferryService.nearbyStops(lat, lng);
		stops = sortStops(result);
		selectedIndex = 0;
		loadingStops = false;
		if (stops.length > 0) {
			refreshDriveTime();
			refreshDepartures();
		}
	}

	function toggleFavourite(stopId: string) {
		const stop = stops.find((s) => s.id === stopId);
		if (!stop) return;
		const updated = { ...favourites };
		if (stopId in updated) {
			delete updated[stopId];
		} else {
			updated[stopId] = stop.name;
		}
		favourites = updated;
		favouritesService.save(favourites);
		const selectedId = selectedStop?.id;
		stops = sortStops(stops);
		if (selectedId) selectedIndex = stops.findIndex((s) => s.id === selectedId);
	}

	function removeFavourite(stopId: string) {
		const updated = { ...favourites };
		delete updated[stopId];
		favourites = updated;
		favouritesService.save(favourites);
		const selectedId = selectedStop?.id;
		stops = sortStops(stops);
		if (selectedId) selectedIndex = stops.findIndex((s) => s.id === selectedId);
	}

	async function refreshDriveTime() {
		const origin = routingOrigin();
		const stop = selectedStop;
		if (!origin || !stop) return;
		const avoidFerries = areaMode;
		const result = await driveTimeService.getDriveTime({
			originLat: origin.lat,
			originLng: origin.lng,
			destLat: stop.latitude,
			destLng: stop.longitude,
			destinationStopId: stop.id,
			destinationName: stop.name,
			avoidFerries
		});
		// Drop a stale response if the user switched port (or mode) while
		// this request was in flight.
		if (selectedStop?.id !== stop.id || areaMode !== avoidFerries) return;
		noFerryFreeRoute = result.noFerryFreeRoute === true;
		driveTimeSeconds = result.durationSeconds;
		distanceMeters = result.distanceMeters;
		route = result.route.map((p) => ({ lat: p.lat, lng: p.lng }));
		// Jump the frozen display to the fresh value immediately; it then
		// holds steady again until the next refresh if still driving.
		displayNow = Date.now();
		if (!customOrigin && position) {
			lastDriveTimeAt = Date.now();
			lastDriveTimePosition = position;
		}
	}

	let lastDriveTimeAt: number | null = null;
	let lastDriveTimePosition: LatLng | null = null;

	// Mirrors the throttle the app used before: refresh at most once a
	// minute, at least once every 10 minutes, or sooner if the device has
	// moved more than 300m since the last refresh — avoids hammering the
	// gateway on every single GPS tick while driving.
	function shouldRefreshDriveTime(pos: LatLng): boolean {
		if (customOrigin) return false;
		if (lastDriveTimeAt === null) return true;
		const elapsed = Date.now() - lastDriveTimeAt;
		if (elapsed >= 10 * 60_000) return true;
		if (elapsed < 60_000) return false;
		if (!lastDriveTimePosition) return true;
		return haversineMeters(lastDriveTimePosition, pos) > 300;
	}

	async function refreshDepartures() {
		const stop = selectedStop;
		if (!stop) return;
		const result = await ferryService.departures(stop.id);
		if (selectedStop?.id !== stop.id) return;
		departures = result;
		const destinations = [...new Set(result.map((d) => d.destination).filter((d) => d !== null))];
		if (destinations.length <= 1) {
			selectedDestination = null;
		} else if (selectedDestination === null || !destinations.includes(selectedDestination)) {
			const preferred = destinationPrefs[stop.id];
			selectedDestination = preferred && destinations.includes(preferred) ? preferred : result[0]?.destination ?? null;
		}
	}

	function selectDestination(destination: string) {
		const stop = selectedStop;
		if (!stop) return;
		selectedDestination = destination;
		destinationPrefs = { ...destinationPrefs, [stop.id]: destination };
		destinationPreferenceService.save(destinationPrefs);
	}

	function openNavigation() {
		const stop = selectedStop;
		if (!stop) return;
		// Prefer the last point of the computed route — it reflects the
		// Places-resolved arrival coordinate from the gateway, which is often
		// more accurate than Entur's raw quay coordinate.
		const dest = route.length > 0 ? route[route.length - 1] : { lat: stop.latitude, lng: stop.longitude };
		const url =
			'https://www.google.com/maps/dir/?api=1' +
			`&destination=${dest.lat},${dest.lng}` +
			'&travelmode=driving&dir_action=navigate';
		window.open(url, '_blank');
	}

	function selectStop(index: number) {
		if (index === selectedIndex) return;
		selectedIndex = index;
		noFerryFreeRoute = false;
		driveTimeSeconds = null;
		distanceMeters = null;
		route = [];
		departures = [];
		selectedDestination = null;
		refreshDriveTime();
		refreshDepartures();
	}

	// Every programmatic camera move goes through this so `onCameraIdle` can
	// tell "we moved the camera" apart from "the user dragged the map" — only
	// the latter should update the custom origin.
	function animateCamera(pos: LatLng, zoom?: number) {
		suppressNextIdle = true;
		mapComponent?.panTo(pos, zoom);
	}

	// Uber-style pin picker: a crosshair sits fixed at the screen center and
	// the map moves underneath it; there is deliberately no click-to-drop-pin
	// handler (that approach was tried in the Flutter app and abandoned —
	// taps on UI stacked above the map could reach the map's own click
	// handler in parallel with the UI, misplacing the pin). Two-step: nothing
	// is committed until "Plasser nål" is pressed, so the user can freely
	// zoom/pan to find the exact spot before it affects anything.
	function enterCustomOriginMode() {
		if (!position) return;
		customOriginMode = true;
		originPlaced = false;
		pendingOrigin = position;
		animateCamera(position, 9);
	}

	function placeCustomOrigin() {
		if (!pendingOrigin) return;
		customOrigin = pendingOrigin;
		originPlaced = true;
		captureRefCamera();
		loadStopsFor(customOrigin.lat, customOrigin.lng);
	}

	function exitCustomOriginMode() {
		customOriginMode = false;
		originPlaced = false;
		customOrigin = null;
		pendingOrigin = null;
		if (position) {
			animateCamera(position, 13);
			loadStopsFor(position.lat, position.lng);
		}
	}

	function onCameraIdle() {
		if (suppressNextIdle) {
			suppressNextIdle = false;
			captureRefCamera();
			return;
		}
		// Once placed, the pin is a normal map marker at a fixed coordinate —
		// further panning/zooming is just regular map browsing and must not
		// move it again.
		if (customOriginMode && !originPlaced) {
			const center = mapComponent?.getCenter();
			if (center) pendingOrigin = center;
			return;
		}
		updateAreaSearchVisibility();
	}

	function captureRefCamera() {
		const center = mapComponent?.getCenter();
		const zoom = mapComponent?.getZoom();
		if (center && zoom !== undefined) refCamera = { center, zoom };
		areaSearchVisible = false;
	}

	// Show the search button only for a real change of view: any zoom
	// change, or a pan of more than ~20% of the visible map height (so a
	// small nudge doesn't pop it up).
	function updateAreaSearchVisibility() {
		const center = mapComponent?.getCenter();
		const zoom = mapComponent?.getZoom();
		const bounds = mapComponent?.getBounds();
		if (!center || zoom === undefined || !bounds) return;
		if (!refCamera) {
			// First idle after the map loads is the initial view itself.
			refCamera = { center, zoom };
			return;
		}
		const viewHeight = haversineMeters(
			{ lat: bounds.south, lng: center.lng },
			{ lat: bounds.north, lng: center.lng }
		);
		const moved =
			zoom !== refCamera.zoom || haversineMeters(center, refCamera.center) > viewHeight * 0.2;
		areaSearchVisible = moved;
		if (moved) areaNotice = null;
	}

	async function searchArea() {
		const bounds = mapComponent?.getBounds();
		if (!bounds || areaSearching) return;
		if (
			bounds.north - bounds.south > MAX_AREA_LAT_SPAN ||
			bounds.east - bounds.west > MAX_AREA_LNG_SPAN
		) {
			areaNotice = 'Zoom inn litt for å søke i dette området.';
			return;
		}
		areaSearching = true;
		areaNotice = null;
		const center = mapComponent?.getCenter() ?? {
			lat: (bounds.north + bounds.south) / 2,
			lng: (bounds.east + bounds.west) / 2
		};
		const result = await ferryService.stopsInArea(bounds, routingOrigin());
		areaSearching = false;
		captureRefCamera();
		areaMode = true;
		// Order by closeness to the middle of the searched view — the user
		// panned there for a reason, so the port they're after is most likely
		// the one in the middle, not the one nearest their own position (which
		// may be an island at the edge with no road). The chip label still
		// shows the distance from the routing origin.
		const fromCenter = (st: FerryStop) =>
			haversineMeters(center, { lat: st.latitude, lng: st.longitude });
		stops = [...result].sort((a, b) => fromCenter(a) - fromCenter(b));
		selectedIndex = 0;
		noFerryFreeRoute = false;
		driveTimeSeconds = null;
		distanceMeters = null;
		route = [];
		departures = [];
		selectedDestination = null;
		if (stops.length > 0) {
			refreshDriveTime();
			refreshDepartures();
		}
	}

	function exitAreaMode() {
		const origin = routingOrigin();
		if (origin) {
			animateCamera(origin, 10);
			loadStopsFor(origin.lat, origin.lng);
		} else {
			areaMode = false;
			noFerryFreeRoute = false;
			stops = [];
			route = [];
			departures = [];
		}
	}

	function handlePosition(pos: GeolocationPosition) {
		position = { lat: pos.coords.latitude, lng: pos.coords.longitude };
		locationError = null;
		// speed is in m/s and null when the device/browser can't determine it
		// (e.g. stationary, or no compatible sensor) — treat unknown as
		// "not driving" rather than guessing.
		speedKmh = pos.coords.speed !== null ? pos.coords.speed * 3.6 : null;
		if (stops.length === 0 && !loadingStops && !areaMode) {
			loadStopsFor(position.lat, position.lng);
		} else if (stops.length > 0 && shouldRefreshDriveTime(position)) {
			refreshDriveTime();
		}
	}

	// Falls back to a whole-of-Norway map view so the app stays usable (via
	// "Egendefinert startpunkt") even when geolocation fails outright, rather
	// than showing nothing at all.
	function showLocationUnavailable() {
		locationError = 'Posisjon utilgjengelig — GPS eller nettverksposisjon kreves.';
		if (!position) position = NORWAY_FALLBACK;
	}

	onMount(() => {
		if (!navigator.geolocation) {
			locationError = 'Denne nettleseren støtter ikke posisjonering.';
			position = NORWAY_FALLBACK;
			return;
		}

		let watchId: number;
		let fallenBack = false;
		let fallbackTimer: ReturnType<typeof setTimeout>;

		// High accuracy (GPS) first. Desktop browsers commonly fail this
		// (e.g. macOS CoreLocation's Wi-Fi based lookup can simply fail with
		// kCLErrorLocationUnknown) even with permission correctly granted, so
		// fall back to a coarser, more reliable lookup rather than giving up.
		function fallbackToApproximate() {
			if (fallenBack) return;
			fallenBack = true;
			navigator.geolocation.clearWatch(watchId);
			usingApproximateLocation = true;
			watchId = navigator.geolocation.watchPosition(handlePosition, onFallbackError, {
				enableHighAccuracy: false
			});
			fallbackTimer = setTimeout(() => {
				if (!position) showLocationUnavailable();
			}, 8000);
		}

		function onInitialError(err: GeolocationPositionError) {
			console.error('[geolocation]', err.code, err.message);
			fallbackToApproximate();
		}

		function onFallbackError(err: GeolocationPositionError) {
			console.error('[geolocation:fallback]', err.code, err.message);
			showLocationUnavailable();
		}

		watchId = navigator.geolocation.watchPosition(handlePosition, onInitialError, {
			enableHighAccuracy: true
		});
		const initialTimeout = setTimeout(() => {
			if (!position) fallbackToApproximate();
		}, 10_000);

		const departureTimer = setInterval(refreshDepartures, 60_000);
		return () => {
			navigator.geolocation.clearWatch(watchId);
			clearInterval(departureTimer);
			clearTimeout(initialTimeout);
			clearTimeout(fallbackTimer);
		};
	});
</script>

<div class="app">
	{#if position}
		<GoogleMap
			bind:this={mapComponent}
			center={position}
			zoom={position === NORWAY_FALLBACK ? NORWAY_ZOOM : 10}
			{route}
			oncameraidle={onCameraIdle}
			markers={[
				...(position !== NORWAY_FALLBACK
					? [{ id: '_me', position, alpha: 1, iconUrl: MY_LOCATION_ICON }]
					: []),
				...(originPlaced && customOrigin
					? [{ id: '_custom_origin', position: customOrigin, alpha: 1, iconUrl: CUSTOM_ORIGIN_ICON }]
					: []),
				...stops.map((s, i) => ({
					id: s.id,
					position: { lat: s.latitude, lng: s.longitude },
					alpha: i === selectedIndex ? 1 : 0.5,
					onClick: () => selectStop(i)
				}))
			]}
		/>
	{/if}

	{#if customOriginMode && !originPlaced}
		<div class="crosshair">
			<MapPin size={36} color="#f97316" fill="#f97316" fill-opacity={0.15} />
		</div>
	{/if}

	<div class="top-stack">
		{#if locationError}
			<div class="location-banner error">
				<span>{locationError}</span>
			</div>
		{:else if usingApproximateLocation && !locationWarningDismissed}
			<div class="location-banner warning">
				<span>Omtrentlig posisjon (WiFi/nettverk). Aktiver GPS for best nøyaktighet.</span>
				<button onclick={() => (locationWarningDismissed = true)} aria-label="Lukk">✕</button>
			</div>
		{/if}

		{#if customOriginMode}
			<CustomOriginBanner placed={originPlaced} onexit={exitCustomOriginMode} />
		{/if}

		{#if areaMode}
			<div class="area-banner">
				<Search size={16} color="#60a5fa" />
				<span class="message">
					Fergekaier i valgt område
					<small>Ruter uten å ta annen ferge først</small>
				</span>
				<button class="exit" onclick={exitAreaMode}>Vis nærmeste</button>
			</div>
		{/if}

		<div
			class="stats-bar"
			role="button"
			tabindex="0"
			onclick={() => {
				if (selectedStop) sheetOpen = true;
			}}
			onkeydown={(e) => {
				if ((e.key === 'Enter' || e.key === ' ') && selectedStop) sheetOpen = true;
			}}
		>
			{#if selectedStop}
				<ChevronDown class="chevron-corner" size={18} aria-hidden="true" />
			{/if}
		{#if !position || loadingStops}
			<p class="loading">{!position ? 'Henter posisjon…' : 'Søker etter ferger…'}</p>
		{:else if selectedStop}
			<div class="stop-name-row">
				<button
					class="favourite-toggle"
					onclick={(e) => {
						e.stopPropagation();
						toggleFavourite(selectedStop!.id);
					}}
					aria-label="Favoritt"
				>
					<Star
						size={18}
						color={favourites[selectedStop.id] ? '#fbbf24' : 'rgba(255,255,255,0.38)'}
						fill={favourites[selectedStop.id] ? '#fbbf24' : 'none'}
					/>
				</button>
				<span class="stop-name">{selectedStop.name}</span>
				{#if !noFerryFreeRoute}
					<span class="drive-time">
						<Car class="car-icon" size={14} aria-hidden="true" />
						{formatDriveTime(driveTimeSeconds)}
					</span>
				{/if}
			</div>
			{#if noFerryFreeRoute}
				<p class="no-route">
					Fant ingen rute til {selectedStop.name} uten å ta en annen ferge først.
				</p>
			{:else}
			<div class="margins">
				<div class="margin">
					<div class="value">{formatMargin(marginFor(prevDep))}</div>
					<div class="label">{prevDep ? formatClock(prevDep.time) : 'Forrige ferge'}</div>
				</div>
				<div class="margin">
					<div class="value next">{formatMargin(marginFor(nextDep))}</div>
					<div class="label">{nextDep ? `Rekker ${formatClock(nextDep.time)}` : 'Neste ferge'}</div>
				</div>
			</div>
			{/if}
		{:else}
			<p class="loading">
				{areaMode ? 'Fant ingen bilferger i dette området.' : 'Fant ingen fergekaier i nærheten.'}
			</p>
		{/if}
		</div>

		{#if position && !(customOriginMode && !originPlaced) && (areaSearchVisible || areaSearching || areaNotice)}
			<div class="area-search-row">
				{#if areaNotice}
					<button class="area-search notice" onclick={() => (areaNotice = null)}>{areaNotice}</button>
				{:else}
					<button class="area-search" onclick={searchArea} disabled={areaSearching}>
						<Search size={15} />
						{areaSearching ? 'Søker…' : 'Søk etter fergekaier her'}
					</button>
				{/if}
			</div>
		{/if}
	</div>

	{#if position}
		<div class="bottom-stack">
			{#if customOriginMode && !originPlaced}
				<button class="place-pin" onclick={placeCustomOrigin}>Plasser nål</button>
			{/if}
			{#if distinctDestinations.length > 1}
				<DestinationSwitcher
					destinations={distinctDestinations}
					selected={selectedDestination}
					onselect={selectDestination}
				/>
			{/if}
			<div class="bottom-bar">
				<PortSwitcher {stops} {selectedIndex} {favourites} selectedRoadMeters={distanceMeters} onselect={selectStop} />
				<OverflowMenu
					oninfo={() => (infoOpen = true)}
					oncustomorigin={enterCustomOriginMode}
					onfavourites={() => (favouritesOpen = true)}
					onnavigate={openNavigation}
					oncontribute={() => (contributeOpen = true)}
				/>
			</div>
		</div>
	{/if}

	{#if sheetOpen && selectedStop}
		<DepartureSheet
			stopId={selectedStop.id}
			destination={selectedDestination}
			stopName={selectedStop.name}
			departures={visibleDepartures}
			{driveTimeSeconds}
			now={displayNow}
			onclose={() => (sheetOpen = false)}
		/>
	{/if}

	{#if infoOpen}
		<InfoDialog onclose={() => (infoOpen = false)} />
	{/if}

	{#if contributeOpen}
		<ContributeDialog onclose={() => (contributeOpen = false)} />
	{/if}

	{#if favouritesOpen}
		<FavouritesSheet
			{favourites}
			onremove={removeFavourite}
			onclose={() => (favouritesOpen = false)}
		/>
	{/if}
</div>

<style>
	:global(html, body) {
		margin: 0;
		font-family: system-ui, sans-serif;
		overscroll-behavior-y: contain;
	}

	.app {
		position: fixed;
		inset: 0;
	}

	.bottom-stack {
		position: absolute;
		bottom: 0;
		left: 0;
		right: 0;
		display: flex;
		flex-direction: column;
		align-items: stretch;
		gap: 10px;
		margin: 0 12px 12px;
	}

	.place-pin {
		background: #1d4ed8;
		border: none;
		border-radius: 14px;
		color: white;
		font-family: inherit;
		font-size: 15px;
		font-weight: 700;
		padding: 14px;
		cursor: pointer;
		box-shadow: 0 4px 16px rgba(29, 78, 216, 0.5);
	}

	.bottom-bar {
		display: flex;
		align-items: center;
		gap: 8px;
		background: rgba(17, 24, 39, 0.9);
		border-radius: 16px;
		padding: 10px 12px;
	}

	.crosshair {
		position: absolute;
		top: 50%;
		left: 50%;
		transform: translate(-50%, calc(-50% - 18px));
		pointer-events: none;
		filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.4));
	}

	.top-stack {
		position: absolute;
		top: 12px;
		left: 12px;
		right: 12px;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	.stats-bar {
		position: relative;
		background: rgba(17, 24, 39, 0.9);
		border: none;
		border-radius: 16px;
		padding: 14px 16px;
		color: white;
		font-family: inherit;
		text-align: left;
		cursor: pointer;
	}

	:global(.chevron-corner) {
		position: absolute;
		top: 10px;
		right: 12px;
		color: rgba(255, 255, 255, 0.38);
	}

	.loading {
		margin: 0;
		color: rgba(255, 255, 255, 0.6);
		font-size: 14px;
	}

	.location-banner {
		display: flex;
		align-items: center;
		gap: 10px;
		border-radius: 14px;
		padding: 11px 14px;
		color: white;
		font-size: 13px;
		font-weight: 500;
	}

	.location-banner span {
		flex: 1;
	}

	.location-banner button {
		background: none;
		border: none;
		color: white;
		font-size: 16px;
		cursor: pointer;
	}

	.location-banner.error {
		background: rgba(220, 38, 38, 0.94);
	}

	.location-banner.warning {
		background: rgba(217, 119, 6, 0.94);
	}

	.area-banner {
		display: flex;
		align-items: center;
		gap: 10px;
		background: rgba(17, 24, 39, 0.9);
		border: 1px solid #3b82f6;
		border-radius: 14px;
		padding: 11px 14px;
		color: white;
	}

	.area-banner .message {
		flex: 1;
		font-size: 13px;
		font-weight: 600;
	}

	.area-banner small {
		display: block;
		font-size: 11px;
		font-weight: 400;
		color: rgba(255, 255, 255, 0.55);
		margin-top: 1px;
	}

	.area-banner .exit {
		background: none;
		border: none;
		color: #60a5fa;
		font-size: 12px;
		font-weight: 600;
		text-decoration: underline;
		padding: 4px 0;
		cursor: pointer;
		font-family: inherit;
		white-space: nowrap;
	}

	.area-search-row {
		display: flex;
		justify-content: center;
	}

	.area-search {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		background: white;
		color: #1d4ed8;
		border: none;
		border-radius: 999px;
		padding: 10px 18px;
		font-family: inherit;
		font-size: 14px;
		font-weight: 700;
		box-shadow: 0 3px 12px rgba(0, 0, 0, 0.3);
		cursor: pointer;
	}

	.area-search:disabled {
		opacity: 0.8;
		cursor: default;
	}

	.area-search.notice {
		background: rgba(17, 24, 39, 0.92);
		color: white;
		font-weight: 500;
		font-size: 13px;
	}

	.no-route {
		margin: 10px 0 2px;
		font-size: 14px;
		line-height: 1.35;
		color: #fca5a5;
	}

	.stop-name-row {
		display: flex;
		align-items: center;
		gap: 8px;
		padding-right: 20px;
	}

	.favourite-toggle {
		background: none;
		border: none;
		padding: 0;
		display: flex;
		cursor: pointer;
		flex-shrink: 0;
	}

	.stop-name {
		flex: 1;
		font-weight: 600;
		font-size: 15px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.drive-time {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		color: rgba(255, 255, 255, 0.6);
		font-size: 12px;
	}


	.margins {
		display: flex;
		margin-top: 10px;
	}

	.margin {
		flex: 1;
		text-align: center;
	}

	.value {
		font-size: 28px;
		font-weight: 700;
		color: rgba(255, 255, 255, 0.4);
	}

	.value.next {
		color: #4ade80;
	}

	.label {
		font-size: 11px;
		color: rgba(255, 255, 255, 0.4);
		margin-top: 2px;
	}
</style>
