import { haversineMeters, type Departure, type FerryStop, type LatLng } from '$lib/types';

const ENDPOINT = 'https://api.entur.io/journey-planner/v3/graphql';
const HEADERS = {
	'Content-Type': 'application/json',
	'ET-Client-Name': 'hand-built-rekkerjegferga'
};

const CAR_FERRY_SUBMODES = new Set(['localCarFerry', 'nationalCarFerry', 'internationalCarFerry']);

interface EnturLine {
	transportSubmode?: string;
}

interface EnturQuay {
	lines?: EnturLine[];
}

interface EnturStopPlace {
	id: string;
	name: string;
	latitude: number;
	longitude: number;
	quays?: EnturQuay[];
}

function hasCarFerry(place: EnturStopPlace): boolean {
	for (const quay of place.quays ?? []) {
		for (const line of quay.lines ?? []) {
			if (line.transportSubmode && CAR_FERRY_SUBMODES.has(line.transportSubmode)) return true;
		}
	}
	return false;
}

export async function nearbyStops(lat: number, lng: number): Promise<FerryStop[]> {
	const query = `
		query($lat: Float!, $lng: Float!) {
			nearest(
				latitude: $lat
				longitude: $lng
				maximumDistance: 100000
				filterByPlaceTypes: [stopPlace]
				filterByModes: [water]
			) {
				edges {
					node {
						distance
						place {
							id
							... on StopPlace {
								name
								latitude
								longitude
								quays {
									lines {
										transportSubmode
									}
								}
							}
						}
					}
				}
			}
		}
	`;
	try {
		const res = await fetch(ENDPOINT, {
			method: 'POST',
			headers: HEADERS,
			body: JSON.stringify({ query, variables: { lat, lng } })
		});
		const body = await res.json();
		const edges: { distance: number; place: EnturStopPlace }[] = body.data.nearest.edges.map(
			(e: { node: { distance: number; place: EnturStopPlace } }) => e.node
		);
		return edges
			.filter((e) => hasCarFerry(e.place))
			.map((e) => ({
				id: e.place.id,
				name: e.place.name,
				latitude: e.place.latitude,
				longitude: e.place.longitude,
				distanceMeters: e.distance
			}));
	} catch (err) {
		console.error('[ferry] nearbyStops error', err);
		return [];
	}
}

export interface Bounds {
	south: number;
	west: number;
	north: number;
	east: number;
}

// Every car-ferry stop place inside the given map bounds, regardless of how
// near it is — unlike nearbyStops(), which only returns what Entur's
// proximity index considers close. Distances are straight-line from
// `origin` (or 0 when there is no usable origin), only used for sorting and
// the distance label.
export async function stopsInArea(bounds: Bounds, origin: LatLng | null): Promise<FerryStop[]> {
	// Two steps to keep the payload small: a bbox can hold thousands of
	// (mostly bus) stops, so first fetch just ids + modes, then fetch quay
	// lines only for the handful of water stops to find the car ferries.
	const bboxQuery = `
		query($minLat: Float!, $minLng: Float!, $maxLat: Float!, $maxLng: Float!) {
			stopPlacesByBbox(
				minimumLatitude: $minLat
				minimumLongitude: $minLng
				maximumLatitude: $maxLat
				maximumLongitude: $maxLng
				filterByInUse: true
			) {
				id
				transportMode
			}
		}
	`;
	const detailsQuery = `
		query($ids: [String]!) {
			stopPlaces(ids: $ids) {
				id
				name
				latitude
				longitude
				quays {
					lines {
						transportSubmode
					}
				}
			}
		}
	`;
	try {
		const bboxRes = await fetch(ENDPOINT, {
			method: 'POST',
			headers: HEADERS,
			body: JSON.stringify({
				query: bboxQuery,
				variables: {
					minLat: bounds.south,
					minLng: bounds.west,
					maxLat: bounds.north,
					maxLng: bounds.east
				}
			})
		});
		const bboxBody = await bboxRes.json();
		const waterIds: string[] = (bboxBody.data.stopPlacesByBbox ?? [])
			.filter((p: { transportMode?: string[] | null }) => (p.transportMode ?? []).includes('water'))
			.map((p: { id: string }) => p.id);
		if (waterIds.length === 0) return [];

		const detailsRes = await fetch(ENDPOINT, {
			method: 'POST',
			headers: HEADERS,
			body: JSON.stringify({ query: detailsQuery, variables: { ids: waterIds } })
		});
		const detailsBody = await detailsRes.json();
		const places: (EnturStopPlace | null)[] = detailsBody.data.stopPlaces ?? [];
		return places
			.filter((p): p is EnturStopPlace => p !== null && hasCarFerry(p))
			.map((p) => ({
				id: p.id,
				name: p.name,
				latitude: p.latitude,
				longitude: p.longitude,
				distanceMeters: origin
					? haversineMeters(origin, { lat: p.latitude, lng: p.longitude })
					: 0
			}));
	} catch (err) {
		console.error('[ferry] stopsInArea error', err);
		return [];
	}
}

interface EstimatedCall {
	expectedDepartureTime: string;
	destinationDisplay?: { frontText?: string };
	serviceJourney?: { transportSubmode?: string };
}

// Default window: from 2 hours ago (so the departure sheet can show the
// ones just missed) to 48 hours ahead — long enough that the "next ferry"
// is always found, even late at night when the next one is tomorrow.
const DEFAULT_PAST_MS = 2 * 60 * 60 * 1000;
const DEFAULT_RANGE_SECONDS = 50 * 60 * 60;

export async function departures(
	stopId: string,
	window?: { start: Date; timeRangeSeconds: number }
): Promise<Departure[]> {
	const startTime = (window?.start ?? new Date(Date.now() - DEFAULT_PAST_MS)).toISOString();
	const timeRange = window?.timeRangeSeconds ?? DEFAULT_RANGE_SECONDS;
	const query = `
		query($id: String!, $startTime: DateTime!, $timeRange: Int!) {
			stopPlace(id: $id) {
				quays {
					estimatedCalls(startTime: $startTime, timeRange: $timeRange, numberOfDepartures: 500) {
						expectedDepartureTime
						destinationDisplay { frontText }
						serviceJourney { transportSubmode }
					}
				}
			}
		}
	`;
	try {
		const res = await fetch(ENDPOINT, {
			method: 'POST',
			headers: HEADERS,
			body: JSON.stringify({ query, variables: { id: stopId, startTime, timeRange } })
		});
		const body = await res.json();
		const quays: { estimatedCalls: EstimatedCall[] }[] = body.data.stopPlace.quays;
		const all: Departure[] = [];
		for (const quay of quays) {
			for (const call of quay.estimatedCalls) {
				const submode = call.serviceJourney?.transportSubmode;
				if (!submode || !CAR_FERRY_SUBMODES.has(submode)) continue;
				all.push({
					time: new Date(call.expectedDepartureTime),
					destination: call.destinationDisplay?.frontText ?? null
				});
			}
		}
		all.sort((a, b) => a.time.getTime() - b.time.getTime());
		// The same sailing can be listed on several quays of one stop place;
		// dedupe per minute (not per hour:minute — the window spans days).
		const seen = new Set<string>();
		return all.filter((d) => {
			const key = `${Math.floor(d.time.getTime() / 60_000)}:${d.destination}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	} catch (err) {
		console.error('[ferry] departures error', err);
		return [];
	}
}
